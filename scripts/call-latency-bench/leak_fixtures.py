#!/usr/bin/env python3
"""Build mic-leak fixtures for the "still working" cues: 16 kHz mono WAVs + a manifest.json in the format the
voice-replay harness (scripts/tests/voice-replay, apps/native/src-tauri/src/voice/replay.rs) ingests.
Worst case assumed: the speaker cue reaches the mic with no echo cancellation, at mic peak -30 / -40 / -50 dBFS.
Speech comes from `say -o` only (never played). Re-uses helpers from scripts/tests/voice-replay/gen.py by import (not edited).

Needs numpy + scipy (TTS venv interpreter):
  "$HOME/Library/Application Support/com.freddai.desktop/voice/tts/venv/bin/python" scripts/call-latency-bench/leak_fixtures.py [out_dir]
Default out_dir: /tmp/call-latency-bench/cues/replay/fixtures
"""
import json
import os
import random
import sys

import numpy as np
from scipy import signal

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "tests", "voice-replay"))
import make_cues  # noqa: E402
import gen  # noqa: E402  (read-only reuse: say_clip, trim, scale_to, quiet, write_wav ...)

SR = gen.SR  # 16000
LEAD_MS = 3000
LEVELS = (-30, -40, -50)
SPEECH_LEVELS = (-30, -40)
GAPS = (150, 400, 1000)
SEED = 20261216


def to16k(x48):
    return signal.resample_poly(x48, 1, 3)


def cue_sources():
    """{source: [(variant_name, 16 kHz float array at its native level), ...]}"""
    bank = make_cues.cue_bank()
    src = {fam: [(n, to16k(c)) for n, c in bank[fam]] for fam in "ABC"}
    src["ack"] = [("reference_current_ack", to16k(make_cues.ack_reference()))]
    return src


def at_peak(x, dbfs):
    return x * (10 ** (dbfs / 20) / np.max(np.abs(x)))


def lvl(db):
    return "m%d" % abs(db)


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else "/tmp/call-latency-bench/cues/replay/fixtures"
    os.makedirs(out, exist_ok=True)
    src = cue_sources()
    scenarios = []
    n_made = [0]

    def room(n_ms):
        r = random.Random(SEED + n_made[0])
        return np.array(gen.quiet(gen.smp(n_ms), r), dtype=np.float64)

    def put(buf, clip, at_ms):
        i = gen.smp(at_ms)
        e = min(i + len(clip), len(buf))
        buf[i:e] += clip[: e - i]

    def emit(name, kind, x, expected, utts, cues, notes):
        n_made[0] += 1
        f = name + ".wav"
        gen.write_wav(os.path.join(out, f), list(x))
        scenarios.append({"name": name, "file": f, "kind": kind, "duration_ms": gen.ms(len(x)),
                          "expected_messages": expected, "utterances": utts, "cues": cues, "notes": notes})

    q = gen.scale_to(gen.trim(gen.say_clip(gen.Q1, gen.USER_VOICE)), gen.USER_RMS)
    q = np.array(q)
    a = np.array(gen.scale_to(gen.trim(gen.say_clip(gen.MID1, gen.USER_VOICE)), gen.USER_RMS))
    b = np.array(gen.scale_to(gen.trim(gen.say_clip(gen.MID2, gen.USER_VOICE)), gen.USER_RMS))

    # (1) + (2) cue only, 10 s of room noise, 6 variants (the ack control repeats its one blip at the same times)
    times = [2800, 3900, 5000, 6100, 7200, 8300]
    for s, variants in src.items():
        for db in LEVELS:
            x = room(10000)
            cues = []
            for k, t in enumerate(times):
                name, clip = variants[k % len(variants)]
                c = at_peak(clip, db)
                put(x, c, t)
                cues.append({"variant": name, "start_ms": t, "end_ms": t + gen.ms(len(c))})
            emit("cueonly_%s_%s" % (s, lvl(db)), "cue_only", x, 0, [], cues,
                 "10 s room noise (sigma 0.0005), %s cues at mic peak %d dBFS" % (s, db))

    # (3) cue then speech: cue ends gap ms before the sentence starts
    END_CUE = 4000
    for gapi, gap in enumerate(GAPS):
        # control without any cue, same speech timing
        x = room(END_CUE + gap + len(q) * 1000 // SR + 8000)
        put(x, q, END_CUE + gap)
        emit("ctl_speech_g%d" % gap, "control", x, 1, [{"text": gen.Q1, "speech_start_ms": END_CUE + gap,
                                                         "last_voiced_ms": END_CUE + gap + gen.ms(len(q))}], [],
             "speech only, same timing as the cuespeech fixtures with gap %d ms" % gap)
        for s, variants in src.items():
            for li, db in enumerate(SPEECH_LEVELS):
                name, clip = variants[(gapi * 2 + li) % len(variants)]
                c = at_peak(clip, db)
                x = room(END_CUE + gap + len(q) * 1000 // SR + 8000)
                put(x, c, END_CUE - gen.ms(len(c)))
                put(x, q, END_CUE + gap)
                emit("cuespeech_%s_g%d_%s" % (s, gap, lvl(db)), "cue_then_speech", x, 1,
                     [{"text": gen.Q1, "speech_start_ms": END_CUE + gap, "last_voiced_ms": END_CUE + gap + gen.ms(len(q))}],
                     [{"variant": name, "start_ms": END_CUE - gen.ms(len(c)), "end_ms": END_CUE}],
                     "%s cue at %d dBFS ends %d ms before the sentence" % (s, db, gap))

    # (4) cue inside a ~900 ms mid-sentence pause
    PAUSE = 900
    sb = LEAD_MS + gen.ms(len(a)) + PAUSE
    total = sb + gen.ms(len(b)) + 8000

    def mid_utt():
        return [{"text": gen.MID1 + " " + gen.MID2, "speech_start_ms": LEAD_MS, "last_voiced_ms": sb + gen.ms(len(b)),
                 "parts": [{"text": gen.MID1, "start_ms": LEAD_MS, "end_ms": LEAD_MS + gen.ms(len(a))},
                           {"text": gen.MID2, "start_ms": sb, "end_ms": sb + gen.ms(len(b))}]}]
    x = room(total)
    put(x, a, LEAD_MS); put(x, b, sb)
    emit("ctl_midpause", "control", x, 1, mid_utt(), [], "900 ms mid-sentence pause, no cue")
    for s, variants in src.items():
        for li, db in enumerate(SPEECH_LEVELS):
            name, clip = variants[(2 + 3 * li) % len(variants)]
            c = at_peak(clip, db)
            t0 = LEAD_MS + gen.ms(len(a)) + 250
            x = room(total)
            put(x, a, LEAD_MS); put(x, b, sb); put(x, c, t0)
            emit("midpause_%s_%s" % (s, lvl(db)), "cue_in_pause", x, 1, mid_utt(),
                 [{"variant": name, "start_ms": t0, "end_ms": t0 + gen.ms(len(c))}],
                 "%s cue at %d dBFS, 250 ms into a 900 ms pause" % (s, db))

    with open(os.path.join(out, "manifest.json"), "w") as f:
        json.dump({"seed": SEED, "sample_rate": SR, "voices": {"user": gen.USER_VOICE}, "user_active_rms": gen.USER_RMS,
                   "quiet_sigma": gen.QUIET_SIGMA, "scenarios": scenarios}, f, indent=2)
    print("wrote %d fixtures + manifest.json to %s" % (len(scenarios), out))


if __name__ == "__main__":
    main()
