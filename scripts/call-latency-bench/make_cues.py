#!/usr/bin/env python3
"""Offline synthesis of "still working" sound-cue prototypes for Freddai voice calls.

Writes 48 kHz mono 16-bit WAVs, verifies each by reading it back, and writes manifest.json.
Pure synthesis (numpy + scipy.signal), deterministic (fixed seeds), never plays audio.

Needs numpy + scipy, e.g. the TTS venv interpreter:
  "$HOME/Library/Application Support/com.freddai.desktop/voice/tts/venv/bin/python" \
     scripts/call-latency-bench/make_cues.py [out_dir]
Default out_dir: <repo>/output/call-latency-bench/cues

Importable: `from make_cues import cue_bank, ack_reference, SR` gives the raw float arrays (used by leak_fixtures.py).
"""
import json
import math
import os
import sys
import wave

import numpy as np
from scipy import signal

SR = 48000
REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
DEFAULT_OUT = os.path.join(REPO, "output", "call-latency-bench", "cues")


def dbfs(x):
    return 20 * math.log10(max(float(x), 1e-12))


def lin(db):
    return 10 ** (db / 20)


def lowpass(x, hz, order=2):
    sos = signal.butter(order, hz, btype="low", fs=SR, output="sos")
    return signal.sosfilt(sos, x)


def bandpass(x, lo, hi, order=2):
    sos = signal.butter(order, [lo, hi], btype="band", fs=SR, output="sos")
    return signal.sosfilt(sos, x)


def taper_ends(x, head_ms=1.0, tail_ms=10.0):
    """Cosine ramps so the file starts and ends exactly at zero."""
    x = x.copy()
    h, t = int(SR * head_ms / 1000), int(SR * tail_ms / 1000)
    if h:
        x[:h] *= 0.5 - 0.5 * np.cos(np.linspace(0, np.pi, h))
    if t:
        x[-t:] *= 0.5 + 0.5 * np.cos(np.linspace(0, np.pi, t))
    x[0] = 0.0
    x[-1] = 0.0
    return x


def normalise_peak(x, peak_dbfs):
    return x * (lin(peak_dbfs) / np.max(np.abs(x)))


# ---------------------------------------------------------------- Family A: soft pulse
# (frequency Hz, start ms, duration ms); waveform
A_VARIANTS = [
    dict(name="A1_single_A4", wave="sine", notes=[(440.00, 0, 140)], total_ms=140),
    dict(name="A2_down_C5_G4", wave="sine", notes=[(523.25, 0, 110), (392.00, 70, 120)], total_ms=190),
    dict(name="A3_up_G4_D5", wave="tri", notes=[(392.00, 0, 110), (587.33, 90, 120)], total_ms=210),
    dict(name="A4_single_E5", wave="sine", notes=[(659.25, 0, 120)], total_ms=120),
    dict(name="A5_up_E4_A4", wave="tri", notes=[(329.63, 0, 120), (440.00, 80, 120)], total_ms=200),
    dict(name="A6_down_D5_C5", wave="sine", notes=[(587.33, 0, 110), (523.25, 60, 110)], total_ms=170),
]


def soft_pulse(v, peak_dbfs=-30.0):
    n = int(SR * v["total_ms"] / 1000)
    out = np.zeros(n)
    for f, start_ms, dur_ms in v["notes"]:
        s, d = int(SR * start_ms / 1000), int(SR * dur_ms / 1000)
        t = np.arange(d) / SR
        ph = 2 * np.pi * f * t
        osc = np.sin(ph) if v["wave"] == "sine" else signal.sawtooth(ph, 0.5)
        tau = (dur_ms / 1000) / math.log(316.0)  # about -50 dB at the end of the note
        env = np.minimum(t / 0.030, 1.0) * np.exp(-np.maximum(t - 0.030, 0.0) / tau)  # 30 ms attack, exponential decay
        seg = osc * env
        e = min(s + d, n)
        out[s:e] += seg[: e - s]
    out = lowpass(out, 1500)
    out = taper_ends(out, 1.0, 12.0)
    return normalise_peak(out, peak_dbfs)


# ---------------------------------------------------------------- Family B: breath / air
B_VARIANTS = [
    dict(name="B1_600Hz_260ms", lo=420, hi=850, ms=260, seed=11),
    dict(name="B2_700Hz_300ms", lo=480, hi=1000, ms=300, seed=12),
    dict(name="B3_800Hz_340ms", lo=550, hi=1150, ms=340, seed=13),
    dict(name="B4_900Hz_280ms", lo=620, hi=1200, ms=280, seed=14),
    dict(name="B5_650Hz_380ms", lo=430, hi=950, ms=380, seed=15),
    dict(name="B6_750Hz_320ms", lo=500, hi=1050, ms=320, seed=16),
]


def breath(v, peak_dbfs=-34.0):
    n = int(SR * v["ms"] / 1000)
    rng = np.random.default_rng(v["seed"])
    x = bandpass(rng.standard_normal(n + 2000), v["lo"], v["hi"])[2000:]  # skip filter start-up
    p = np.arange(n) / n
    env = np.sin(np.pi * p ** 0.75) ** 2  # slow swell (peak about 42 % in), longer fade
    x = taper_ends(x * env, 1.0, 12.0)
    return normalise_peak(x, peak_dbfs)


# ---------------------------------------------------------------- Family C: wood tick pair
C_VARIANTS = [
    dict(name="C1_gap90_f250", gap=90, f=250, f2=320, tail=130, seed=21),
    dict(name="C2_gap110_f320", gap=110, f=320, f2=280, tail=120, seed=22),
    dict(name="C3_gap125_f400", gap=125, f=400, f2=340, tail=110, seed=23),
    dict(name="C4_gap140_f300", gap=140, f=300, f2=380, tail=130, seed=24),
    dict(name="C5_gap150_f500", gap=150, f=500, f2=420, tail=100, seed=25),
    dict(name="C6_gap160_f360", gap=160, f=360, f2=300, tail=120, seed=26),
]


def tick(f, rng, ms=110):
    n = int(SR * ms / 1000)
    t = np.arange(n) / SR
    body = np.sin(2 * np.pi * f * t) * np.exp(-t / 0.022) + 0.35 * np.sin(2 * np.pi * f * 2.3 * t) * np.exp(-t / 0.010)
    click = bandpass(rng.standard_normal(n), 300, 1200) * np.exp(-t / 0.003) * 0.6  # muted tap transient
    x = body + click
    x *= np.minimum(t / 0.002, 1.0)  # 2 ms attack
    return x


def wood_tick_pair(v, peak_dbfs=-30.0):
    rng = np.random.default_rng(v["seed"])
    gap = int(SR * v["gap"] / 1000)
    t1, t2 = tick(v["f"], rng), tick(v["f2"], rng) * 0.8
    n = gap + len(t2) + int(SR * v["tail"] / 1000) - len(t2)
    n = max(n, gap + len(t2))
    out = np.zeros(n)
    out[: len(t1)] += t1
    out[gap : gap + len(t2)] += t2
    out = lowpass(out, 1500)
    out = taper_ends(out, 1.0, 12.0)
    return normalise_peak(out, peak_dbfs)


def cue_bank():
    """{family letter: [(name, float array at 48 kHz), ...]} at each family's own nominal peak."""
    return {
        "A": [(v["name"], soft_pulse(v)) for v in A_VARIANTS],
        "B": [(v["name"], breath(v)) for v in B_VARIANTS],
        "C": [(v["name"], wood_tick_pair(v)) for v in C_VARIANTS],
    }


# ---------------------------------------------------------------- reference: the current ackCue.ts blip
def ack_reference():
    """Offline render of packages/app/src/conversation/ackCue.ts: two sine notes (587.33 Hz at 0 s for 0.17 s,
    739.99 Hz at 0.12 s for 0.18 s), gain 0.0001 -> PEAK 0.07 linear over 35 ms, then exponential to 0.0001 at the
    note end, summed through a WebAudio lowpass biquad (1800 Hz, Q = 1 dB, RBJ cookbook). Oscillators stop 20 ms after the end."""
    peak_gain, attack, lp_hz = 0.07, 0.035, 1800.0
    notes = [(587.33, 0.0, 0.17), (739.99, 0.12, 0.18)]
    n = int(SR * 0.32)
    out = np.zeros(n)
    for f, t0, d in notes:
        s = int(round(t0 * SR))
        m = int((d + 0.02) * SR)
        t = np.arange(m) / SR
        env = np.where(
            t < attack,
            0.0001 + (peak_gain - 0.0001) * (t / attack),
            peak_gain * (0.0001 / peak_gain) ** np.clip((t - attack) / (d - attack), 0, None),
        )
        env = np.where(t > d, 0.0001, env)
        seg = np.sin(2 * np.pi * f * t) * env
        e = min(s + m, n)
        out[s:e] += seg[: e - s]
    q = 10 ** (1.0 / 20)  # WebAudio lowpass Q is in dB
    w0 = 2 * np.pi * lp_hz / SR
    alpha = math.sin(w0) / (2 * q)
    cw = math.cos(w0)
    b = np.array([(1 - cw) / 2, 1 - cw, (1 - cw) / 2])
    a = np.array([1 + alpha, -2 * cw, 1 - alpha])
    return signal.lfilter(b / a[0], a / a[0], out)


# ---------------------------------------------------------------- demos
def place(buf, clip, at_s):
    i = int(round(at_s * SR))
    e = min(i + len(clip), len(buf))
    buf[i:e] += clip[: e - i]


def cut_at(buf, at_s, fade_ms=60.0):
    """Speech started: fade whatever is playing out over fade_ms from at_s, then silence."""
    i, f = int(round(at_s * SR)), int(SR * fade_ms / 1000)
    buf[i : i + f] *= 0.5 + 0.5 * np.cos(np.linspace(0, np.pi, f))
    buf[i + f :] = 0.0


def sequence_demo(clips, picks, times=(1.4, 4.2, 7.3), cut_s=8.0, total_s=9.0):
    assert all(picks[i] != picks[i + 1] for i in range(len(picks) - 1)), "same variant twice in a row"
    buf = np.zeros(int(total_s * SR))
    for k, t in zip(picks, times):
        place(buf, clips[k], t)
    cut_at(buf, cut_s)
    return buf


def to_pcm16(x):
    return np.clip(np.round(x * 32767.0), -32768, 32767).astype("<i2")


def write_wav(path, x):
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(to_pcm16(x).tobytes())


def verify(path):
    """Read the WAV back and measure it."""
    with wave.open(path, "rb") as w:
        assert (w.getnchannels(), w.getsampwidth(), w.getframerate()) == (1, 2, SR), "unexpected format"
        raw = w.readframes(w.getnframes())
    pcm = np.frombuffer(raw, dtype="<i2")
    x = pcm.astype(np.float64) / 32768.0
    peak = float(np.max(np.abs(x))) if len(x) else 0.0
    rms = float(math.sqrt(np.mean(x ** 2))) if len(x) else 0.0
    nz = np.nonzero(np.abs(pcm) > 0)[0]
    return {
        "duration_ms": round(len(pcm) * 1000 / SR, 1),
        "peak_dbfs": round(dbfs(peak), 2) if peak > 0 else None,
        "rms_dbfs": round(dbfs(rms), 2) if rms > 0 else None,
        "clipping": bool(np.any(np.abs(pcm.astype(np.int32)) >= 32767)),
        "dc_offset": round(float(np.mean(x)), 8),
        "dc_offset_dbfs": round(dbfs(abs(float(np.mean(x)))), 1) if abs(float(np.mean(x))) > 0 else None,
        "first_sample": int(pcm[0]),
        "last_sample": int(pcm[-1]),
        "starts_and_ends_at_zero": bool(abs(int(pcm[0])) <= 2 and abs(int(pcm[-1])) <= 2),
        "nonzero_span_ms": [round(int(nz[0]) * 1000 / SR, 1), round(int(nz[-1]) * 1000 / SR, 1)] if len(nz) else None,
    }


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_OUT
    os.makedirs(out, exist_ok=True)
    bank = cue_bank()
    files = []

    def emit(fname, x, kind, extra=None, expect=None):
        path = os.path.join(out, fname)
        write_wav(path, x)
        m = verify(path)
        m.update({"file": fname, "kind": kind})
        if extra:
            m.update(extra)
        if expect:
            lo, hi = expect["peak_dbfs"]
            m["peak_in_target"] = bool(m["peak_dbfs"] is not None and lo <= m["peak_dbfs"] <= hi)
            lo, hi = expect["ms"]
            m["duration_in_target"] = bool(lo <= m["duration_ms"] <= hi)
        files.append(m)

    for fam, label, pk, ms in (("A", "soft_pulse", (-31, -29), (120, 220)), ("B", "breath_air", (-35, -33), (250, 400)),
                               ("C", "wood_tick_pair", (-31, -29), (90, 500))):
        for name, clip in bank[fam]:
            emit(f"{name}.wav", clip, f"cue_family_{fam}_{label}", {"family": fam}, {"peak_dbfs": pk, "ms": ms})

    emit("reference_current_ack.wav", ack_reference(), "reference_current_ack",
         {"note": "offline render of packages/app/src/conversation/ackCue.ts (peak gain 0.07, lowpass 1800 Hz, Q 1 dB); ends at about -80 dB, not hard zero"})

    picks = {"A": [1, 4, 2], "B": [0, 3, 5], "C": [2, 0, 4]}
    for fam, label in (("A", "soft_pulse"), ("B", "breath_air"), ("C", "wood_tick_pair")):
        clips = [c for _, c in bank[fam]]
        names = [n for n, _ in bank[fam]]
        seq = sequence_demo(clips, picks[fam])
        emit(f"demo_seq_{fam}_{label}_slow_reply_9s.wav", seq, "sequence_demo",
             {"family": fam, "cues": [{"t_s": t, "variant": names[k]} for k, t in zip(picks[fam], (1.4, 4.2, 7.3))],
              "speech_start_cut_s": 8.0, "cut_fade_ms": 60,
              "note": "3 cues; third ends before the 8.0 s cut, so the cut only shows silence continuing (see the mid-cue demo for an audible cut)"})
        mid = np.zeros(int(3.0 * SR))
        place(mid, clips[picks[fam][0]], 1.0)
        cut_at(mid, 1.08)
        emit(f"demo_seq_{fam}_{label}_interrupted_midcue_3s.wav", mid, "stop_demo",
             {"family": fam, "cue": names[picks[fam][0]], "cue_start_s": 1.0, "speech_start_cut_s": 1.08, "cut_fade_ms": 60})

    emit("demo_fast_reply_no_cue_1s.wav", np.zeros(SR), "fast_reply_no_cue",
         {"note": "reply arrived within the threshold: nothing plays, 1.0 s of digital silence"})

    bad = [f["file"] for f in files if f["clipping"] or not f["starts_and_ends_at_zero"] and f["kind"] != "reference_current_ack"
           or f.get("peak_in_target") is False or f.get("duration_in_target") is False]
    manifest = {"sample_rate": SR, "format": "mono 16-bit PCM WAV", "generator": "scripts/call-latency-bench/make_cues.py",
                "all_checks_passed": not bad, "failed": bad, "files": files}
    with open(os.path.join(out, "manifest.json"), "w") as fh:
        json.dump(manifest, fh, indent=2)
    print(f"{'file':58s} {'ms':>7s} {'peak':>7s} {'rms':>7s} clip dc(dBFS) zero-ends")
    for f in files:
        print(f"{f['file']:58s} {f['duration_ms']:7.1f} {str(f['peak_dbfs']):>7s} {str(f['rms_dbfs']):>7s} "
              f"{str(f['clipping']):5s} {str(f['dc_offset_dbfs']):>8s} {f['starts_and_ends_at_zero']}")
    print("ALL CHECKS PASSED" if not bad else f"FAILED: {bad}")
    sys.exit(0 if not bad else 1)


if __name__ == "__main__":
    main()
