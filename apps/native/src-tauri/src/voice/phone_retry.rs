//! A second local decode only for strongly voiced phone clips that produced no raw text.
use super::silero::{VoiceStats, CHUNK};
use std::time::Instant;

pub(super) type RawOut = (String, Vec<(f32, f32, String)>);

pub(super) fn recognize(
    samples: &[f32],
    model: &str,
    phone: Option<(&str, VoiceStats)>,
    mut decode: impl FnMut(&[f32]) -> Result<RawOut, String>,
) -> Result<RawOut, String> {
    let first = decode(samples)?;
    let Some((id, voice)) = phone else {
        return Ok(first);
    };
    if model != "parakeet-v3"
        || !first.0.is_empty()
        || voice.voiced_ms < 640
        || voice.max_prob < 0.95
    {
        return Ok(first);
    }
    // Keep eight 32 ms frames before onset for quiet consonants. Don't retry on a
    // missing onset, an already short lead-in or a multi-chunk recording.
    let cut = voice.first_voice.unwrap_or(0).saturating_sub(8 * CHUNK);
    if cut == 0 || cut >= samples.len() || samples.len() > 40 * 16_000 {
        return Ok(first);
    }
    let started = Instant::now();
    // Cropping alone still produced blanks on voiced AAC clips. Deterministic
    // low-level dither (peak -78 dBFS) on the retry copy only. Smart Turn and
    // the gates always see the original samples and duration.
    let mut seed = 1u32;
    let retry: Vec<_> = samples[cut..]
        .iter()
        .map(|x| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            x + (seed as i32 as f32 / 2147483648.0) * (4.0 / 32768.0)
        })
        .collect();
    let result = decode(&retry);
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
            if n == 1 {
                assert_eq!(input, samples);
                return Ok(Default::default());
            }
            assert_eq!(input.len(), samples.len() - 4096);
            assert!(input.iter().all(|v| (v - 0.1).abs() < 0.000123));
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
