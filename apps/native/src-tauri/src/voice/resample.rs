//! Downmix + resample to 16 kHz mono f32 (rubato sinc).

use rubato::{
    Resampler, SincFixedIn, SincInterpolationParameters, SincInterpolationType, WindowFunction,
};

const TARGET: u32 = 16_000;

/// Errors are returned, never papered over: feeding wrong-rate audio to a model produces garbage text,
/// so a failed resample must reach the user as a transcription error.
pub fn resample_to_16k_mono(
    samples: &[f32],
    from_rate: u32,
    channels: u16,
) -> Result<Vec<f32>, String> {
    let mono: Vec<f32> = if channels <= 1 {
        samples.to_vec()
    } else {
        let ch = channels as usize;
        samples
            .chunks_exact(ch)
            .map(|f| f.iter().sum::<f32>() / ch as f32)
            .collect()
    };
    if from_rate == TARGET || mono.is_empty() {
        return Ok(mono);
    }
    if from_rate == 0 {
        let error = "input sample rate is 0 Hz";
        super::transcribe::log_event(
            "voice.resample.failed",
            &format!("from_rate={from_rate} channels={channels} error={error}"),
        );
        return Err(format!("Could not convert audio to 16 kHz: {error}"));
    }
    let ratio = TARGET as f64 / from_rate as f64;
    match run_resampler(&mono, ratio) {
        Ok(out) => Ok(out),
        Err(e) => {
            super::transcribe::log_event(
                "voice.resample.failed",
                &format!(
                    "from_rate={from_rate} channels={channels} error={}",
                    e.replace(['\n', '\r'], " ")
                ),
            );
            Err(format!(
                "Could not convert audio from {from_rate} Hz to 16 kHz: {e}"
            ))
        }
    }
}

fn run_resampler(mono: &[f32], ratio: f64) -> Result<Vec<f32>, String> {
    // Real inputs are 8 kHz to 384 kHz; rubato panics (rather than erroring) on degenerate ratios, so reject them here.
    if !(ratio.is_finite() && (0.02..=16.0).contains(&ratio)) {
        return Err(format!("unsupported resampling ratio {ratio}"));
    }
    let params = SincInterpolationParameters {
        sinc_len: 64,
        f_cutoff: 0.95,
        interpolation: SincInterpolationType::Linear,
        oversampling_factor: 128,
        window: WindowFunction::BlackmanHarris2,
    };
    let mut resampler =
        SincFixedIn::<f32>::new(ratio, 1.0, params, mono.len(), 1).map_err(|e| e.to_string())?;
    let mut out = resampler
        .process(&[mono.to_vec()], None)
        .map_err(|e| e.to_string())?;
    let out = if out.is_empty() {
        return Err("resampler returned no channels".into());
    } else {
        out.remove(0)
    };
    if out.is_empty() {
        return Err("resampler produced no samples".into());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stereo_48k_one_second_gives_about_16000_samples() {
        let input: Vec<f32> = (0..48_000)
            .flat_map(|i| {
                let v = (i as f32 / 100.0).sin() * 0.5;
                [v, v]
            })
            .collect();
        let out = resample_to_16k_mono(&input, 48_000, 2).unwrap();
        assert!((out.len() as i64 - 16_000).abs() < 512, "got {}", out.len());
    }

    #[test]
    fn passthrough_at_16k_mono() {
        let input = vec![0.1f32; 100];
        assert_eq!(resample_to_16k_mono(&input, 16_000, 1).unwrap(), input);
    }

    #[test]
    fn resampler_failure_is_an_error_not_wrong_rate_audio() {
        let input = vec![0.1f32; 1000];
        // Public entry point: an unusable input rate is an Err (never the un-resampled samples).
        let e = resample_to_16k_mono(&input, 0, 1).unwrap_err();
        assert!(e.contains("Could not convert audio"), "{e}");
        // Core: a ratio the resampler rejects is an Err, and so is an empty result for non-empty input.
        assert!(run_resampler(&input, f64::NAN).is_err());
        assert!(run_resampler(&input, 0.0).is_err());
        assert!(resample_to_16k_mono(&input, u32::MAX, 1).is_err());
        let n = run_resampler(&vec![0.1f32; 4800], 1.0 / 3.0).unwrap().len();
        assert!((n as i64 - 1600).abs() < 200, "got {n}");
    }
}
