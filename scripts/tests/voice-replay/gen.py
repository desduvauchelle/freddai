#!/usr/bin/env python3
"""Generate offline voice-call replay fixtures (16 kHz mono 16-bit WAV + manifest.json).

Usage: gen.py [out_dir]   (default /tmp/freddai-voice-replay/fixtures)
Speech comes from `say -o <file>` only: nothing is ever played through the speakers.
Stdlib only, fixed random seed.
"""
import array, json, math, os, random, subprocess, sys, tempfile, wave

SR = 16000
SEED = 20260612
USER_VOICE = "Samantha"
TV_VOICE = "Daniel"
USER_RMS = 0.06          # speech-active RMS of the user (about -24 dBFS)
QUIET_SIGMA = 0.0005     # "near-silence": about -66 dBFS gaussian, not digital zero
LEAD_MS = 3000           # first utterance starts here (calibration needs the first 2.5 s of background)

Q1 = "What's the weather like in Paris today?"
Q2 = "Can you remind me to call the dentist tomorrow morning?"
MID1 = "I was thinking that maybe we could"
MID2 = "go to the park tomorrow."
LONG = ("I wanted to walk you through the plan for next week. First, we need to finish the budget review "
        "and send the numbers to the finance team by Tuesday. Second, the design mockups for the new onboarding "
        "flow should be ready for feedback on Wednesday, so please set aside an hour to go through them. "
        "Third, I would like to schedule a call with the supplier to discuss the delivery delay, because it affects "
        "the launch date. Finally, remember to book the venue for the team dinner on Friday, and let me know if "
        "anyone has dietary requirements that we should plan for.")
TV1 = ("In other news tonight, the city council has approved a new plan to expand the public transport network "
       "over the next five years. The proposal includes two new tram lines, additional bus routes in the northern "
       "suburbs, and a major upgrade to the central station. Officials say the project will reduce commuting times "
       "by nearly twenty percent, although some residents have raised concerns about construction noise and "
       "disruption to local businesses during the building phase.")
TV2 = ("Turning to the weather, a broad area of high pressure will bring settled conditions across most of the "
       "country through the weekend. Expect plenty of sunshine on Saturday with temperatures reaching the low "
       "twenties, while Sunday will turn a little cloudier in the west with a chance of light showers by the evening. "
       "Next week looks more unsettled, with rain spreading from the Atlantic and winds picking up along the coast.")


def say_clip(text, voice, rate=None):
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "c.wav")
        cmd = ["say", "-v", voice, "-o", p, "--data-format=LEI16@16000"]
        if rate:
            cmd += ["-r", str(rate)]
        subprocess.run(cmd + [text], check=True)
        with wave.open(p, "rb") as w:
            assert w.getframerate() == SR and w.getnchannels() == 1 and w.getsampwidth() == 2, "unexpected say format"
            a = array.array("h"); a.frombytes(w.readframes(w.getnframes()))
    return [s / 32768.0 for s in a]


def frames_rms(x, frame=80):
    return [math.sqrt(sum(v * v for v in x[i:i + frame]) / frame) for i in range(0, len(x) - frame + 1, frame)]


def trim(x):
    """Strip leading/trailing digital silence; returns the voiced span only."""
    fr = frames_rms(x, 80)
    mx = max(fr)
    idx = [i for i, v in enumerate(fr) if v > 0.02 * mx]
    return x[idx[0] * 80: (idx[-1] + 1) * 80]


def active_rms(x):
    fr = frames_rms(x, 320)
    mx = max(fr)
    sel = [v * v for v in fr if v > 0.1 * mx]
    return math.sqrt(sum(sel) / len(sel))


def scale_to(x, rms):
    g = rms / active_rms(x)
    return [v * g for v in x]


def whole_rms(x):
    return math.sqrt(sum(v * v for v in x) / len(x))


def quiet(n, rng):
    return [rng.gauss(0, QUIET_SIGMA) for _ in range(n)]


def fan(n, rng, rms):
    """Steady fan-like noise: pink (Paul Kellet) blended with leaky brown, normalised to `rms`."""
    b0 = b1 = b2 = b3 = b4 = b5 = b6 = 0.0
    br = 0.0
    out = []
    for _ in range(n):
        w = rng.gauss(0, 1)
        b0 = 0.99886 * b0 + w * 0.0555179
        b1 = 0.99332 * b1 + w * 0.0750759
        b2 = 0.96900 * b2 + w * 0.1538520
        b3 = 0.86650 * b3 + w * 0.3104856
        b4 = 0.55000 * b4 + w * 0.5329522
        b5 = -0.7616 * b5 - w * 0.0168980
        pink = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362
        b6 = w * 0.115926
        br = 0.995 * br + 0.1 * w
        out.append(0.6 * pink + 0.4 * 4 * br)
    g = rms / whole_rms(out)
    return [v * g for v in out]


def tile(x, n):
    out = []
    while len(out) < n:
        out.extend(x)
    return out[:n]


def ms(n):
    return int(round(n * 1000 / SR))


def smp(m):
    return int(round(m * SR / 1000))


def put(buf, clip, at_ms, gain=1.0):
    i = smp(at_ms)
    for k, v in enumerate(clip):
        if i + k < len(buf):
            buf[i + k] += v * gain


def write_wav(path, x):
    a = array.array("h", (max(-32768, min(32767, int(round(v * 32767)))) for v in x))
    with wave.open(path, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR); w.writeframes(a.tobytes())


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else "/tmp/freddai-voice-replay/fixtures"
    os.makedirs(out, exist_ok=True)
    print("voices: user=%s tv=%s" % (USER_VOICE, TV_VOICE))
    clips = {}
    def user(text):
        if text not in clips:
            clips[text] = scale_to(trim(say_clip(text, USER_VOICE)), USER_RMS)
        return clips[text]
    scenarios = []
    idx = [0]

    def emit(name, kind, x, utts, expected, notes=""):
        idx[0] += 1
        f = name + ".wav"
        write_wav(os.path.join(out, f), x)
        scenarios.append({"name": name, "file": f, "kind": kind, "duration_ms": ms(len(x)),
                          "expected_messages": expected, "utterances": utts, "notes": notes})
        print("  %-18s %6.1fs expected=%d" % (name, len(x) / SR, expected))

    def rng_for():
        return random.Random(SEED + idx[0] + 1)

    def utt(text, start_ms, clip_len_samples):
        return {"text": text, "speech_start_ms": start_ms, "last_voiced_ms": start_ms + ms(clip_len_samples)}

    # clean_question / short / stop (near-silence room)
    for name, text, tail in (("clean_question", Q1, 8000), ("clean_short", "Yes.", 8000), ("clean_stop", "Stop.", 8000)):
        c = user(text)
        r = rng_for()
        x = quiet(smp(LEAD_MS) + len(c) + smp(tail), r)
        put(x, c, LEAD_MS)
        emit(name, "clean", x, [utt(text, LEAD_MS, len(c))], 1)

    # two_turns
    c1, c2 = user(Q1), user(Q2)
    r = rng_for()
    gap = 6000
    s2 = LEAD_MS + ms(len(c1)) + gap
    x = quiet(smp(s2) + len(c2) + smp(8000), r)
    put(x, c1, LEAD_MS); put(x, c2, s2)
    emit("two_turns", "clean", x, [utt(Q1, LEAD_MS, len(c1)), utt(Q2, s2, len(c2))], 2, "6 s gap between the questions")

    # mid_pause
    a, b = user(MID1), user(MID2)
    r = rng_for()
    pause = 1500
    sb = LEAD_MS + ms(len(a)) + pause
    x = quiet(smp(sb) + len(b) + smp(8000), r)
    put(x, a, LEAD_MS); put(x, b, sb)
    u = {"text": MID1 + " " + MID2, "speech_start_ms": LEAD_MS, "last_voiced_ms": sb + ms(len(b)),
         "parts": [{"text": MID1, "start_ms": LEAD_MS, "end_ms": LEAD_MS + ms(len(a))},
                   {"text": MID2, "start_ms": sb, "end_ms": sb + ms(len(b))}]}
    emit("mid_pause", "clean", x, [u], 1, "1.5 s pause mid-sentence; expect ONE message with both halves")

    # long_dictation
    c = user(LONG)
    r = rng_for()
    x = quiet(smp(LEAD_MS) + len(c) + smp(8000), r)
    put(x, c, LEAD_MS)
    emit("long_dictation", "clean", x, [utt(LONG, LEAD_MS, len(c))], 1, "one long dictation with natural say pauses")

    # fan + speech
    cq = user(Q1)
    for snr in (10, 0):
        r = rng_for()
        n = smp(LEAD_MS) + len(cq) + smp(8000)
        noise_rms = USER_RMS / (10 ** (snr / 20))
        x = fan(n, r, noise_rms)
        put(x, cq, LEAD_MS)
        emit("fan_speech_%ddb" % snr, "fan_speech", x, [utt(Q1, LEAD_MS, len(cq))], 1,
             "fan noise rms %.4f, %d dB SNR vs speech-active rms %.3f" % (noise_rms, snr, USER_RMS))

    # fan_only (60 s, level of the +10 dB case)
    r = rng_for()
    fan_rms = USER_RMS / (10 ** (10 / 20))
    emit("fan_only", "noise_only", fan(smp(60000), r, fan_rms), [], 0, "60 s fan, rms %.4f (the +10 dB level)" % fan_rms)

    # clicks_only
    r = rng_for()
    x = quiet(smp(60000), r)
    t = 2800.0
    nclk = 0
    while t < 59000:
        dur = r.uniform(5, 20)
        amp = r.uniform(0.3, 0.8)
        n = smp(dur)
        for k in range(n):
            i = smp(t) + k
            x[i] += amp * r.uniform(-1, 1) * math.exp(-4.0 * k / n)
        nclk += 1
        t += r.uniform(300, 2000)
    emit("clicks_only", "noise_only", x, [], 0, "%d clicks, 5-20 ms, amp 0.3-0.8, every 0.3-2 s" % nclk)

    # noise_onset
    r = rng_for()
    x = quiet(smp(40000), r)
    nz = fan(smp(30000), r, fan_rms)
    put(x, nz, 10000)
    emit("noise_onset", "noise_only", x, [], 0, "near-silence, fan (rms %.4f) switches on abruptly at 10 s" % fan_rms)

    # tv
    tv_rms = USER_RMS * 10 ** (-12 / 20)
    tvclip = scale_to(trim(say_clip(TV1, TV_VOICE)) + [0.0] * smp(600) + trim(say_clip(TV2, TV_VOICE)), tv_rms)
    r = rng_for()
    n = smp(40000)
    x = quiet(n, r)
    put(x, tile(tvclip, n), 0)
    emit("tv_only", "tv", x, [], 0, "tv voice (%s) for 40 s at -12 dB vs user level; a VAD cannot tell voices apart" % TV_VOICE)

    tv15 = [v * 10 ** (-3 / 20) for v in tvclip]  # -15 dB overall (tvclip is -12 dB)
    r = rng_for()
    su = 8000
    end_user = su + ms(len(cq))
    n = smp(end_user + 15000)
    x = quiet(n, r)
    put(x, tile(tv15, n), 0)
    put(x, cq, su)
    emit("tv_then_user", "tv", x, [utt(Q1, su, len(cq))], 1,
         "tv (%s) at -15 dB throughout, user asks at 8 s, tv keeps talking 15 s after" % TV_VOICE)

    with open(os.path.join(out, "manifest.json"), "w") as f:
        json.dump({"seed": SEED, "sample_rate": SR, "voices": {"user": USER_VOICE, "tv": TV_VOICE},
                   "user_active_rms": USER_RMS, "quiet_sigma": QUIET_SIGMA, "scenarios": scenarios}, f, indent=2)
    print("wrote %s/manifest.json (%d scenarios)" % (out, len(scenarios)))


if __name__ == "__main__":
    main()
