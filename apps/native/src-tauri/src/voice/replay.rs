//! Offline end-to-end replay of the voice-call pipeline from WAV fixtures instead of the microphone.
//!
//! This is a REPLICA of the per-segment steps in the live transcribe worker (`call::run`, the
//! `voice-call-transcribe` thread), not a call into it: the worker is welded to the Tauri emit
//! closure, the stop flag and the pending counter, so it cannot be shared without a behaviour-risky
//! refactor of a file other agents are editing. The replica calls the same functions in the same order:
//!   1. `Segmenter::new(VadConfig::new(silence_ms, DEFAULT_MIN_SPEECH_MS))` fed in 20 ms chunks
//!   2. `dispatch_segment` quiet gate: skip when `peak < quiet_threshold(max(floor_start, floor_end))`
//!   3. `silero::analyze` -> skip `not_voice` when `!is_voice()` (analysis error: fail open, as live)
//!   4. `smart_turn::analyze` over [rolling tail of previous Silero-accepted segment + gap silence, if the gap
//!      < `TURN_CONTEXT_GAP_MS`] + segment; the tail is `TURN_TAIL_SAMPLES` and is only updated for segments that
//!      passed Silero (same as live). Live uses wall-clock epoch ms for `end_ts`; the replay uses audio-time ms.
//!   5. `transcribe::transcribe_samples(root, &samples)`
//!   6. `transcript_gate::classify` with the same `SegmentStats` -> skip with reason, else `segment`.
//! Not reproduced: the `w_stop` checks (never set here), `log_segment`/`log_drop` log lines, `shared.pending`
//! and the engine `state` events (the TS side synthesises those from the timeline).
//!
//! Run: REPLAY_MANIFEST=<manifest.json> REPLAY_OUT=<out.json> cargo test --release -p freddai-native --lib voice::replay -- --ignored --nocapture

use super::call::{
    quiet_threshold, EndReason, Segmenter, VadConfig, VadEvent, DEFAULT_MIN_SPEECH_MS,
    TURN_CONTEXT_GAP_MS, TURN_TAIL_SAMPLES,
};
use super::transcript_gate::{classify, SegmentStats};
use super::{decode, silero, smart_turn, transcribe};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Instant;

const ROOT: &str = "/tmp/freddai-voice-replay/root";
const CHUNK: usize = 320; // 20 ms at 16 kHz, the live segmenter window

fn median(v: &mut Vec<f64>) -> f64 {
    if v.is_empty() {
        return 0.0;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[v.len() / 2]
}

struct Costs {
    silero: Vec<f64>,
    turn: Vec<f64>,
    stt: Vec<f64>,
}

fn replay_one(
    root: &std::path::Path,
    samples: &[f32],
    silence_ms: u32,
    costs: &mut Costs,
) -> Vec<Value> {
    let cfg = VadConfig::new(silence_ms.clamp(200, 10_000), DEFAULT_MIN_SPEECH_MS);
    let mut seg = Segmenter::new(cfg);
    let mut events: Vec<Value> = vec![];
    let mut prev_tail: Option<(Vec<f32>, u128)> = None;
    let mut next_id = 1u64;
    let mut fed = 0usize;
    for chunk in samples.chunks(CHUNK) {
        fed += chunk.len();
        let now_ms = (fed as u64 * 1000 / 16_000) as u128;
        for ev in seg.feed(chunk) {
            match ev {
                VadEvent::Calibrated(c) => events.push(
                    json!({"ev": "calibrated", "t": now_ms, "floor": c.floor, "start_threshold": c.start_threshold}),
                ),
                VadEvent::SpeechStart { at_ms, .. } => {
                    events.push(json!({"ev": "speech_start", "t": at_ms, "at_ms": at_ms}))
                }
                VadEvent::Segment {
                    samples: seg_samples,
                    duration_ms,
                    end,
                } => {
                    let id = next_id;
                    next_id += 1;
                    events.push(json!({
                        "ev": "segment_closed", "t": now_ms, "id": id,
                        "ms_since_voiced": end.silent_ms, "duration_ms": duration_ms,
                        "reason": end.reason.as_str(), "forced": end.reason == EndReason::MaxDuration,
                        "peak": end.speech_peak, "floor_start": end.floor_start, "floor_end": end.floor_end,
                    }));
                    // 2. quiet gate (call::dispatch_segment)
                    let floor = end.floor_start.max(end.floor_end);
                    let threshold = quiet_threshold(floor);
                    if end.speech_peak < threshold {
                        events.push(json!({"ev": "skipped", "t": now_ms, "id": id, "reason": "quiet",
                            "silero_ms": 0.0, "turn_ms": 0.0, "stt_ms": 0.0}));
                        continue;
                    }
                    // 3. Silero
                    let t0 = Instant::now();
                    let mut voiced_ms: Option<u64> = None;
                    let mut not_voice = false;
                    let mut max_prob = 0f32;
                    match silero::analyze(&seg_samples) {
                        Ok(v) => {
                            voiced_ms = Some(v.voiced_ms);
                            max_prob = v.max_prob;
                            not_voice = !v.is_voice();
                        }
                        Err(e) => eprintln!("REPLAY voice_gate_error id={id} {e}"),
                    }
                    let silero_ms = t0.elapsed().as_secs_f64() * 1000.0;
                    costs.silero.push(silero_ms);
                    if not_voice {
                        events.push(json!({"ev": "skipped", "t": now_ms, "id": id, "reason": "not_voice",
                            "voiced_ms": voiced_ms, "max_prob": max_prob,
                            "silero_ms": silero_ms, "turn_ms": 0.0, "stt_ms": 0.0}));
                        continue;
                    }
                    // 4. Smart Turn with rolling context
                    let t1 = Instant::now();
                    let mut turn_complete: Option<f32> = None;
                    let start_ts = now_ms.saturating_sub(duration_ms as u128);
                    let mut ctx: Vec<f32> = Vec::new();
                    if let Some((tail, prev_end)) = &prev_tail {
                        let gap_ms = start_ts.saturating_sub(*prev_end);
                        if gap_ms < TURN_CONTEXT_GAP_MS {
                            ctx.extend_from_slice(tail);
                            ctx.resize(ctx.len() + (gap_ms as usize) * 16, 0.0);
                        }
                    }
                    ctx.extend_from_slice(&seg_samples);
                    match smart_turn::analyze(&ctx) {
                        Ok(v) => turn_complete = Some(v.probability),
                        Err(e) => eprintln!("REPLAY turn_model_error id={id} {e}"),
                    }
                    prev_tail = Some((
                        ctx[ctx.len() - ctx.len().min(TURN_TAIL_SAMPLES)..].to_vec(),
                        now_ms,
                    ));
                    let turn_ms = t1.elapsed().as_secs_f64() * 1000.0;
                    costs.turn.push(turn_ms);
                    // 5. STT
                    let t2 = Instant::now();
                    let r = transcribe::transcribe_samples(root, &seg_samples);
                    let stt_ms = t2.elapsed().as_secs_f64() * 1000.0;
                    costs.stt.push(stt_ms);
                    match r {
                        Err(e) => events.push(json!({"ev": "failed", "t": now_ms, "id": id, "error": e,
                            "silero_ms": silero_ms, "turn_ms": turn_ms, "stt_ms": stt_ms})),
                        Ok(tr) => {
                            let text = tr.text.trim().to_string();
                            // Present only when a dictionary rule changed the text: `text` is corrected, `rawText` is not.
                            let raw_text = tr.raw.as_ref().map(|r| r.text.trim().to_string());
                            let stats = SegmentStats {
                                duration_ms: Some(duration_ms),
                                peak: Some(end.speech_peak),
                                floor: Some(floor),
                                voiced_ms,
                            };
                            // 6. transcript gate
                            if let Some(reason) = classify(&text, &stats) {
                                events.push(json!({"ev": "skipped", "t": now_ms, "id": id,
                                    "reason": reason.as_str(), "text": text, "rawText": raw_text, "turnComplete": turn_complete,
                                    "voiced_ms": voiced_ms,
                                    "silero_ms": silero_ms, "turn_ms": turn_ms, "stt_ms": stt_ms}));
                            } else {
                                events.push(json!({"ev": "segment", "t": now_ms, "id": id, "text": text, "rawText": raw_text,
                                    "turnComplete": turn_complete, "voiced_ms": voiced_ms,
                                    "silero_ms": silero_ms, "turn_ms": turn_ms, "stt_ms": stt_ms}));
                            }
                        }
                    }
                }
            }
        }
    }
    events
}

#[test]
#[ignore]
fn voice_replay() {
    let manifest_path = std::env::var("REPLAY_MANIFEST").expect("REPLAY_MANIFEST");
    let out_path = std::env::var("REPLAY_OUT").expect("REPLAY_OUT");
    let silence_ms: u32 = std::env::var("REPLAY_SILENCE_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(700);
    let root = PathBuf::from(std::env::var("REPLAY_ROOT").unwrap_or_else(|_| ROOT.into()));
    let manifest: Value =
        serde_json::from_str(&std::fs::read_to_string(&manifest_path).unwrap()).unwrap();
    let base = PathBuf::from(&manifest_path)
        .parent()
        .unwrap()
        .to_path_buf();
    let scenarios = manifest["scenarios"]
        .as_array()
        .expect("manifest.scenarios");
    let model = super::ready(&root).unwrap_or_else(|e| panic!("voice not ready at {root:?}: {e}"));
    println!("replay: model={model} silence_ms={silence_ms} root={root:?}");

    // Warm every model once so load time is not charged to the first scenario.
    let warm: Vec<f32> = (0..32_000)
        .map(|i| 0.05 * ((i as f32) * 0.07).sin() * (1.0 + ((i / 400) % 3) as f32))
        .collect();
    let _ = silero::analyze(&warm);
    let _ = smart_turn::analyze(&warm);
    let _ = transcribe::transcribe_samples(&root, &warm);

    let mut costs = Costs {
        silero: vec![],
        turn: vec![],
        stt: vec![],
    };
    let mut out = vec![];
    for sc in scenarios {
        let name = sc["name"].as_str().unwrap();
        let wav = base.join(sc["file"].as_str().unwrap());
        let samples = decode::decode_to_16k_mono(&wav).expect("decode fixture");
        let t = Instant::now();
        let events = replay_one(&root, &samples, silence_ms, &mut costs);
        println!(
            "\n=== {name} ({:.1}s audio, replay {:.1}s wall, expected_messages={})",
            samples.len() as f64 / 16_000.0,
            t.elapsed().as_secs_f64(),
            sc["expected_messages"]
        );
        for e in &events {
            let ev = e["ev"].as_str().unwrap();
            if ev == "calibrated" {
                continue;
            }
            println!(
                "  {:>7} ms  {:<14} {}",
                e["t"],
                ev,
                match ev {
                    "speech_start" => String::new(),
                    "segment_closed" => format!(
                        "dur={}ms since_voiced={}ms reason={}",
                        e["duration_ms"], e["ms_since_voiced"], e["reason"]
                    ),
                    _ => format!(
                        "{} text={} turnComplete={} silero={:.0}ms turn={:.0}ms stt={:.0}ms",
                        e["reason"],
                        e["text"],
                        e["turnComplete"],
                        e["silero_ms"].as_f64().unwrap_or(0.0),
                        e["turn_ms"].as_f64().unwrap_or(0.0),
                        e["stt_ms"].as_f64().unwrap_or(0.0)
                    ),
                }
            );
        }
        out.push(json!({"name": name, "events": events}));
    }
    let (ms, mt, mst) = (
        median(&mut costs.silero),
        median(&mut costs.turn),
        median(&mut costs.stt),
    );
    println!(
        "\nmedian compute: silero={ms:.1}ms turn={mt:.1}ms stt={mst:.1}ms (n={})",
        costs.stt.len()
    );
    let build = if cfg!(debug_assertions) {
        "debug"
    } else {
        "release"
    };
    let doc = json!({
        "silence_ms": silence_ms, "model": model, "build": build,
        "median_ms": {"silero": ms, "turn": mt, "stt": mst},
        "scenarios": out,
    });
    std::fs::write(&out_path, serde_json::to_string_pretty(&doc).unwrap()).unwrap();
    println!("wrote {out_path}");
}
