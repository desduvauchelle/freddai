//! One pure gate between "STT returned text" and "text becomes a user message" for voice calls.
//!
//! Background noise is transcribed as junk ("Mm-hmm.", "Thank you.", "[BLANK_AUDIO]"). `classify` decides, from the
//! text plus what is known about the audio, whether to drop it. Every drop is logged by `log_drop` (never silent).

use super::call::quiet_threshold;
use std::sync::atomic::{AtomicU64, Ordering};

/// "Thank you" / "bye" style hallucinations are dropped only when the audio looks like silence: Silero found less
/// than this much voiced audio ...
pub const COND_MIN_VOICED_MS: u64 = 300;
/// ... or the segment peak is below this multiple of the quiet threshold ...
pub const COND_PEAK_QUIET_MULT: f32 = 2.0;
/// ... or the segment is shorter than this.
pub const COND_MIN_DURATION_MS: u64 = 400;

/// What is known about the audio behind a transcript. Every field is optional; unknown fields never trigger a drop.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct SegmentStats {
    pub duration_ms: Option<u64>,
    pub peak: Option<f32>,
    /// Noise floor the VAD measured (feeds `quiet_threshold`). Unknown floor counts as 0 (the minimum threshold).
    pub floor: Option<f32>,
    /// Silero voiced milliseconds.
    pub voiced_ms: Option<u64>,
}

impl SegmentStats {
    fn is_unknown(&self) -> bool {
        self.duration_ms.is_none() && self.peak.is_none() && self.voiced_ms.is_none()
    }

    /// True when any known stat says the segment is (near) silence.
    fn looks_silent(&self) -> bool {
        self.voiced_ms.is_some_and(|v| v < COND_MIN_VOICED_MS)
            || self.peak.is_some_and(|p| {
                p < COND_PEAK_QUIET_MULT * quiet_threshold(self.floor.unwrap_or(0.0))
            })
            || self.duration_ms.is_some_and(|d| d < COND_MIN_DURATION_MS)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DropReason {
    Empty,
    Filler,
    Hallucination,
    /// "you", "bye", "thank you", "thanks": dropped only because the audio looked like silence.
    ConditionalHallucination,
}

impl DropReason {
    pub fn as_str(self) -> &'static str {
        match self {
            DropReason::Empty => "empty",
            DropReason::Filler => "filler",
            DropReason::Hallucination => "hallucination",
            DropReason::ConditionalHallucination => "conditional_hallucination",
        }
    }
}

/// Always junk, whatever the audio.
const HALLUCINATIONS: &[&str] = &[
    "thanks for watching",
    "thank you for watching",
    "thank you so much for watching",
    "blank audio",
    "silence",
    "music",
    "inaudible",
];

/// Real things a person may say, but also what Whisper/Parakeet emit for silence. Dropped only on silent-looking audio.
const CONDITIONAL_HALLUCINATIONS: &[&str] = &["you", "bye", "thank you", "thanks"];

/// Non-lexical fillers/backchannels, in collapsed form (see `collapse_repeats`): "mm", "mmm" -> "m", "hmmm" -> "hm",
/// "uh-huh" -> "uhuh". Real words like "yes", "no", "okay", "stop" are NOT here.
const FILLERS: &[&str] = &[
    "m", "hm", "mhm", "uh", "um", "uhm", "er", "erm", "ah", "oh", "eh", "huh", "uhuh",
];

fn collapse_repeats(w: &str) -> String {
    let mut out = String::new();
    for c in w.chars() {
        if !out.ends_with(c) {
            out.push(c);
        }
    }
    out
}

/// Lowercase, punctuation to spaces, whitespace collapsed ("[BLANK_AUDIO]" -> "blank audio").
fn normalize(text: &str) -> String {
    text.chars()
        .map(|c| {
            if c.is_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                ' '
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// A whole-text bracketed tag such as "[BLANK_AUDIO]", "(music)", "[Music]".
fn is_bracket_tag(text: &str) -> bool {
    let t = text.trim();
    (t.starts_with('[') && t.ends_with(']') || t.starts_with('(') && t.ends_with(')'))
        && t.chars().count() > 2
}

/// Always-drop hallucination (no audio check).
pub fn is_hallucination(text: &str) -> bool {
    is_bracket_tag(text) || HALLUCINATIONS.contains(&normalize(text).as_str())
}

/// Hallucination that is only junk when the audio looks silent.
fn is_conditional_hallucination(text: &str) -> bool {
    CONDITIONAL_HALLUCINATIONS.contains(&normalize(text).as_str())
}

/// True when the text is made only of filler sounds ("Mm.", "Hmmm...", "Uh-huh.", "um uh"). Lowercases, drops
/// punctuation (hyphens join words, so "uh-huh" is one token) and collapses repeated letters.
pub fn is_filler_only(text: &str) -> bool {
    let words: Vec<String> = text
        .to_lowercase()
        .replace(['-', '\u{2010}', '\u{2011}', '\u{2013}', '\u{2014}'], "")
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(collapse_repeats)
        .collect();
    if words.is_empty() {
        return false; // empty text is handled by the empty path
    }
    // "uh huh" / "mm hmm" written with a space: also accept adjacent pairs joined.
    let mut i = 0;
    while i < words.len() {
        let pair = words
            .get(i + 1)
            .map(|n| collapse_repeats(&format!("{}{n}", words[i])));
        if FILLERS.contains(&words[i].as_str()) {
            i += 1;
        } else if pair.as_deref().is_some_and(|p| FILLERS.contains(&p)) {
            i += 2;
        } else {
            return false;
        }
    }
    true
}

/// `Some(reason)` when the transcript must not become a user message, `None` when it should be kept.
pub fn classify(text: &str, stats: &SegmentStats) -> Option<DropReason> {
    if normalize(text).is_empty() && !is_bracket_tag(text) {
        return Some(DropReason::Empty);
    }
    if is_hallucination(text) {
        return Some(DropReason::Hallucination);
    }
    if is_filler_only(text) {
        return Some(DropReason::Filler);
    }
    if is_conditional_hallucination(text) && (stats.is_unknown() || stats.looks_silent()) {
        return Some(DropReason::ConditionalHallucination);
    }
    None
}

static DROPPED_TOTAL: AtomicU64 = AtomicU64::new(0);

/// Process-wide count of transcripts dropped by the gate (tests; the count is also in every drop line).
#[cfg(test)]
pub fn dropped_total() -> u64 {
    DROPPED_TOTAL.load(Ordering::Relaxed)
}

/// Formats the structured drop line and bumps the counter. Pure apart from the counter, so it is testable.
pub fn drop_line(
    id: impl std::fmt::Display,
    reason: DropReason,
    stats: &SegmentStats,
    text: &str,
) -> String {
    let total = DROPPED_TOTAL.fetch_add(1, Ordering::Relaxed) + 1;
    let clipped: String = text.chars().take(200).collect::<String>().replace('"', "'");
    let opt = |v: Option<String>| v.unwrap_or_else(|| "unknown".into());
    format!(
        "ev=voice_call_transcript_dropped id={id} reason={} duration_ms={} peak={} floor={} voiced_ms={} dropped_total={total} text=\"{clipped}\"",
        reason.as_str(),
        opt(stats.duration_ms.map(|v| v.to_string())),
        opt(stats.peak.map(|v| format!("{v:.5}"))),
        opt(stats.floor.map(|v| format!("{v:.5}"))),
        opt(stats.voiced_ms.map(|v| v.to_string())),
    )
}

/// Logs one structured line for a dropped transcript (stderr, like every other `ev=` line).
pub fn log_drop(id: impl std::fmt::Display, reason: DropReason, stats: &SegmentStats, text: &str) {
    eprintln!("{}", drop_line(id, reason, stats, text));
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONE: SegmentStats = SegmentStats {
        duration_ms: None,
        peak: None,
        floor: None,
        voiced_ms: None,
    };
    /// A clearly spoken segment: 1.2 s, loud, mostly voiced.
    const LOUD: SegmentStats = SegmentStats {
        duration_ms: Some(1200),
        peak: Some(0.08),
        floor: Some(0.001),
        voiced_ms: Some(900),
    };
    /// A clearly silent-looking segment: short, quiet, barely voiced.
    const QUIET: SegmentStats = SegmentStats {
        duration_ms: Some(300),
        peak: Some(0.005),
        floor: Some(0.001),
        voiced_ms: Some(100),
    };

    #[test]
    fn drops_empty() {
        for t in ["", "   ", ".", "...", "—"] {
            assert_eq!(classify(t, &LOUD), Some(DropReason::Empty), "{t:?}");
        }
    }

    #[test]
    fn drops_fillers_even_when_loud() {
        for t in [
            "Mm.",
            "mm",
            "mmm",
            "Mm-hmm.",
            "mm hmm",
            "Mhm",
            "uh",
            "Um",
            "uhm",
            "er",
            "Erm",
            "Ah.",
            "Oh.",
            "eh",
            "huh",
            "Hmm...",
            "Uh-huh.",
            "uh huh",
            "uh uh",
            "um um um",
            "Uhh, um.",
            "Hmmm",
            "mm-hmm mm-hmm",
        ] {
            assert_eq!(classify(t, &LOUD), Some(DropReason::Filler), "{t:?}");
            assert_eq!(
                classify(t, &NONE),
                Some(DropReason::Filler),
                "{t:?} no stats"
            );
        }
    }

    #[test]
    fn drops_always_hallucinations_even_when_loud() {
        for t in [
            "blank audio",
            "Silence.",
            "Music",
            "[Music]",
            "(music)",
            "[BLANK_AUDIO]",
            "(inaudible)",
            "Inaudible",
            "Thanks for watching!",
            "Thank you for watching.",
            "Thank you so much for watching.",
        ] {
            assert_eq!(classify(t, &LOUD), Some(DropReason::Hallucination), "{t:?}");
        }
    }

    #[test]
    fn conditional_hallucinations_dropped_on_silent_looking_audio() {
        for t in [
            "you",
            " You. ",
            "bye",
            "Bye.",
            "Thank you.",
            "thank you",
            "Thanks",
            "thanks!",
        ] {
            assert_eq!(
                classify(t, &QUIET),
                Some(DropReason::ConditionalHallucination),
                "{t:?} quiet+short"
            );
        }
    }

    #[test]
    fn conditional_hallucination_triggers_are_independent() {
        let base = LOUD;
        let short = SegmentStats {
            duration_ms: Some(399),
            ..base
        };
        let unvoiced = SegmentStats {
            voiced_ms: Some(299),
            ..base
        };
        // quiet_threshold(0.001) = 0.0045, so 2x = 0.009.
        let quiet = SegmentStats {
            peak: Some(0.0089),
            ..base
        };
        for s in [short, unvoiced, quiet] {
            assert_eq!(
                classify("Thank you.", &s),
                Some(DropReason::ConditionalHallucination),
                "{s:?}"
            );
        }
        let edge = SegmentStats {
            duration_ms: Some(400),
            voiced_ms: Some(300),
            peak: Some(0.0091),
            ..base
        };
        assert_eq!(classify("Thank you.", &edge), None);
    }

    #[test]
    fn keeps_loud_long_thank_you_and_bye() {
        for t in ["Thank you.", "thank you", "Thanks!", "Bye.", "bye", "you"] {
            assert_eq!(classify(t, &LOUD), None, "{t:?}");
        }
    }

    #[test]
    fn conditional_with_no_stats_is_dropped() {
        for t in ["you", "Thank you.", "bye", "thanks"] {
            assert_eq!(
                classify(t, &NONE),
                Some(DropReason::ConditionalHallucination),
                "{t:?}"
            );
        }
    }

    #[test]
    fn partial_stats_only_use_what_is_known() {
        let voiced_only = SegmentStats {
            voiced_ms: Some(800),
            ..NONE
        };
        assert_eq!(classify("thank you", &voiced_only), None);
        let short_only = SegmentStats {
            duration_ms: Some(200),
            ..NONE
        };
        assert_eq!(
            classify("thank you", &short_only),
            Some(DropReason::ConditionalHallucination)
        );
    }

    #[test]
    fn keeps_real_words_whatever_the_audio() {
        for t in [
            "yes",
            "No",
            "ok",
            "Okay.",
            "Stop.",
            "wait",
            "Sure",
            "Yeah",
            "yep",
            "Nope",
            "go ahead",
            "Do it",
            "hello",
            "Hello!",
            "mm-hmm, go ahead",
            "um yes",
            "uh, stop",
            "oh no",
            "Thank you for the summary",
            "open the settings",
            "you there?",
            "Um, can you check my email",
            "Hmm, interesting",
            "thank you very much",
        ] {
            for s in [&LOUD, &QUIET, &NONE] {
                assert_eq!(classify(t, s), None, "{t:?} {s:?}");
            }
        }
    }

    #[test]
    fn reason_strings_are_stable() {
        assert_eq!(DropReason::Empty.as_str(), "empty");
        assert_eq!(DropReason::Filler.as_str(), "filler");
        assert_eq!(DropReason::Hallucination.as_str(), "hallucination");
        assert_eq!(
            DropReason::ConditionalHallucination.as_str(),
            "conditional_hallucination"
        );
    }

    #[test]
    fn drop_line_is_structured_clipped_escaped_and_counted() {
        let before = dropped_total();
        let long = format!("say \"hi\" {}", "x".repeat(300));
        let line = drop_line(7, DropReason::Filler, &LOUD, &long);
        assert!(line.starts_with("ev=voice_call_transcript_dropped id=7 reason=filler duration_ms=1200 peak=0.08000 floor=0.00100 voiced_ms=900 dropped_total="), "{line}");
        assert!(line.contains("text=\"say 'hi' "), "{line}");
        let text = line.split("text=\"").nth(1).unwrap().trim_end_matches('"');
        assert_eq!(text.chars().count(), 200);
        assert!(dropped_total() > before);
        let none = drop_line(8, DropReason::Empty, &NONE, "");
        assert!(
            none.contains("duration_ms=unknown peak=unknown floor=unknown voiced_ms=unknown"),
            "{none}"
        );
    }
}
