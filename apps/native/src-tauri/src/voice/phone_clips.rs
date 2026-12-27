//! Replays saved phone-call clips (call-debug `audio/user-*.m4a`) through the real gated phone path
//! (`transcribe_file_gated`: decode -> Silero -> Parakeet + Smart Turn -> transcript gate) and writes one
//! line per clip, so a recognition change can be compared before/after on the same audio.
//!
//! Run: CLIPS_DIR=<dir of .m4a clips> CLIPS_ROOT=<temp root with voice/settings.json + voice/models> \
//!      CLIPS_OUT=<out.json> cargo test -p freddai-native --lib voice::phone_clips -- --ignored --nocapture
//! Never point CLIPS_ROOT at the real app data root: use a temp dir whose `voice/models` links to the models.

use super::{decode, transcribe, transcribe_file_gated};
use serde_json::{json, Value};
use std::path::PathBuf;

fn dither(samples: &[f32], peak: f32) -> Vec<f32> {
    let mut seed = 1u32;
    samples
        .iter()
        .map(|x| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            x + (seed as i32 as f32 / 2147483648.0) * peak
        })
        .collect()
}

#[test]
#[ignore]
fn replay_phone_clips() {
    let dir = PathBuf::from(std::env::var("CLIPS_DIR").expect("CLIPS_DIR"));
    let root = PathBuf::from(std::env::var("CLIPS_ROOT").expect("CLIPS_ROOT"));
    let out = std::env::var("CLIPS_OUT").expect("CLIPS_OUT");
    // CLIPS_NOISE: comma-separated white-noise peaks (0 = unchanged) to try on the raw, ungated Parakeet input.
    let noise: Vec<f32> = std::env::var("CLIPS_NOISE")
        .map(|v| v.split(',').filter_map(|x| x.trim().parse().ok()).collect())
        .unwrap_or_default();
    let only: Option<Vec<String>> = std::env::var("CLIPS_ONLY")
        .ok()
        .map(|v| v.split(',').map(|s| s.trim().to_string()).collect());
    let mut files: Vec<PathBuf> = std::fs::read_dir(&dir)
        .expect("read CLIPS_DIR")
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            let name = p.file_stem().and_then(|s| s.to_str()).unwrap_or("");
            p.extension().and_then(|e| e.to_str()) == Some("m4a")
                && only.as_ref().map_or(true, |o| o.iter().any(|x| x == name))
        })
        .collect();
    files.sort();
    let mut rows: Vec<Value> = vec![];
    for path in &files {
        let name = path.file_stem().unwrap().to_str().unwrap().to_string();
        let (text, turn) = match transcribe_file_gated(&root, path, &name) {
            Ok((t, turn)) => (t.text, turn),
            Err(e) => (format!("ERROR: {e}"), None),
        };
        println!("{name} | {text}");
        let mut row = json!({"clip": name, "text": text, "turn": turn});
        if !noise.is_empty() {
            let samples = decode::decode_to_16k_mono(path).expect("decode");
            for level in &noise {
                let input = if *level > 0.0 { dither(&samples, *level) } else { samples.clone() };
                let started = std::time::Instant::now();
                let t = transcribe::transcribe_samples(&root, &input)
                    .map(|t| t.text)
                    .unwrap_or_else(|e| format!("ERROR: {e}"));
                let key = format!("noise{level}");
                println!("    {key:<12} {:>5} ms | {t}", started.elapsed().as_millis());
                row[key] = json!(t);
            }
        }
        rows.push(row);
    }
    std::fs::write(&out, serde_json::to_string_pretty(&rows).unwrap()).unwrap();
    println!("wrote {out} ({} clips)", rows.len());
    transcribe::unload_all();
}
