//! Phone-call input conditioning for local Parakeet v3: a faint noise floor on every clip, and a second
//! decode for strongly voiced clips that still produced no raw text.
use super::silero::{VoiceStats, CHUNK};
use std::time::Instant;

pub(super) type RawOut = (String, Vec<(f32, f32, String)>);

/// Peak of the deterministic white-noise floor added to the Parakeet copy of a phone clip (-54 dBFS).
/// Phone capture (voice processing, Bluetooth headsets) gates the gaps between words down to digital
/// silence; Parakeet v3 then stops emitting text mid-clip or returns nothing at all. Measured on 105
/// saved call clips against Whisper large-v3-turbo: word error 34% -> 16%, blank clips 21 -> 2.
pub(super) const NOISE_FLOOR_PEAK: f32 = 0.002;

fn with_noise_floor(samples: &[f32]) -> Vec<f32> {
    let mut seed = 1u32;
    samples
        .iter()
        .map(|x| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            x + (seed as i32 as f32 / 2147483648.0) * NOISE_FLOOR_PEAK
        })
        .collect()
}

pub(super) fn recognize(
    samples: &[f32],
    model: &str,
    phone: Option<(&str, VoiceStats)>,
    mut decode: impl FnMut(&[f32]) -> Result<RawOut, String>,
) -> Result<RawOut, String> {
    let Some((id, voice)) = phone else {
        return decode(samples);
    };
    if model != "parakeet-v3" {
        return decode(samples);
    }
    // Only the recognizer hears the floor. Silero, Smart Turn and the gates keep the original samples.
    let floored = with_noise_floor(samples);
    let first = decode(&floored)?;
    if !first.0.is_empty() || voice.voiced_ms < 640 || voice.max_prob < 0.95 {
        return Ok(first);
    }
    // Keep eight 32 ms frames before onset for quiet consonants. Don't retry on a
    // missing onset, an already short lead-in or a multi-chunk recording.
    let cut = voice.first_voice.unwrap_or(0).saturating_sub(8 * CHUNK);
    if cut == 0 || cut >= samples.len() || samples.len() > 40 * 16_000 {
        return Ok(first);
    }
    let started = Instant::now();
    let result = decode(&floored[cut..]);
    let outcome = match &result {
        Err(_) => "error",
        Ok((text, _)) if text.is_empty() => "empty",
        Ok(_) => "raw_text",
    };
    eprintln!("voice.call.empty_retry source=phone id={id} voiced_ms={} cut_ms={} elapsed_ms={} outcome={outcome}", voice.voiced_ms, cut / 16, started.elapsed().as_millis());
    let (text, mut segments) = result?;
    let offset = cut as f32 / 16_000.0;
    for (start, end, _) in &mut segments {
        *start += offset;
        *end += offset;
    }
    Ok((text, segments))
}

#[cfg(test)]
mod tests {
    use super::*;

    const VOICE: VoiceStats = VoiceStats {
        first_voice: Some(16 * CHUNK),
        voiced_ms: 1024,
        max_prob: 0.99,
    };

    #[test]
    fn retries_once_and_preserves_recording_clock() {
        let samples = vec![0.1; 32000];
        let mut n = 0;
        let out = recognize(&samples, "parakeet-v3", Some(("test", VOICE)), |input| {
            n += 1;
            assert!(input.iter().all(|v| (v - 0.1).abs() <= NOISE_FLOOR_PEAK));
            if n == 1 {
                assert_eq!(input.len(), samples.len());
                return Ok(Default::default());
            }
            assert_eq!(input.len(), samples.len() - 4096);
            Ok(("keep".into(), vec![(0.0, 0.5, "keep".into())]))
        })
        .unwrap();
        assert_eq!(n, 2);
        assert_eq!(out.1.len(), 1);
        let (start, end, word) = &out.1[0];
        assert!((start - 0.256).abs() < f32::EPSILON);
        assert!((end - 0.756).abs() < f32::EPSILON);
        assert_eq!(word, "keep");
    }

    #[test]
    fn noise_floor_is_only_for_phone_parakeet_v3_and_fills_digital_silence() {
        let silence = vec![0.0f32; 16000];
        for (model, gate, floored) in [
            ("parakeet-v3", Some(("test", VOICE)), true),
            ("parakeet-v3", None, false),
            ("parakeet-v2", Some(("test", VOICE)), false),
            ("whisper-turbo-q5", Some(("test", VOICE)), false),
        ] {
            recognize(&silence, model, gate, |input| {
                let peak = input.iter().fold(0.0f32, |m, x| m.max(x.abs()));
                if floored {
                    assert!(peak > NOISE_FLOOR_PEAK * 0.9 && peak <= NOISE_FLOOR_PEAK);
                    assert!(input.iter().filter(|x| **x == 0.0).count() < 4);
                } else {
                    assert_eq!(input, silence);
                }
                Ok(("kept".into(), vec![]))
            })
            .unwrap();
        }
    }

    #[test]
    fn never_replaces_text_or_retries_weak_unscored_or_other_models() {
        let phone = Some(("test", VOICE));
        for (model, gate, text) in [
            ("parakeet-v3", phone, "do not send it"),
            ("parakeet-v3", phone, "um"),
            ("parakeet-v3", None, ""),
            ("parakeet-v2", phone, ""),
            ("whisper", phone, ""),
            (
                "parakeet-v3",
                Some((
                    "test",
                    VoiceStats {
                        voiced_ms: 320,
                        ..VOICE
                    },
                )),
                "",
            ),
            (
                "parakeet-v3",
                Some((
                    "test",
                    VoiceStats {
                        max_prob: 0.7,
                        ..VOICE
                    },
                )),
                "",
            ),
            (
                "parakeet-v3",
                Some((
                    "test",
                    VoiceStats {
                        first_voice: Some(512),
                        ..VOICE
                    },
                )),
                "",
            ),
        ] {
            let mut n = 0;
            let out = recognize(&[0.1; 32000], model, gate, |_| {
                n += 1;
                Ok((text.to_string(), vec![]))
            })
            .unwrap();
            assert_eq!(n, 1);
            assert_eq!(out.0, text);
        }
    }

    #[test]
    fn empty_stays_empty_and_errors_propagate() {
        for error in [0, 1, 2] {
            let mut n = 0;
            let result = recognize(&[0.1; 32000], "parakeet-v3", Some(("test", VOICE)), |_| {
                n += 1;
                if error == n {
                    Err("failed".into())
                } else {
                    Ok(Default::default())
                }
            });
            assert_eq!(n, if error == 1 { 1 } else { 2 });
            if error == 0 {
                assert!(result.unwrap().0.is_empty())
            } else {
                assert_eq!(result.unwrap_err(), "failed")
            }
        }
    }
}
