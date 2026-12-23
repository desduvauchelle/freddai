#!/usr/bin/env python3
"""Stand-in for the Segmenter's Silero onset confirmation, using the SAME model file the app embeds
(apps/native/src-tauri/src/voice/assets/silero_vad.onnx) through onnxruntime, mirroring silero.rs `infer`
(512-sample frames, 64-sample context, state [2,1,128]). The replay harness (replay.rs) never calls
Segmenter::set_voice_probe, so its SpeechStart is energy-only; this script supplies the missing confirm step.

Per cue (fixtures' manifest "cues"): fresh state, audio from 300 ms before the cue to the cue end (the live probe
resets at a candidate start and is fed 300 ms pre-roll), per-frame probabilities -> max_prob and the confirm rule
(CONFIRM_RULE: prob >= 0.5 for >= 64 ms, i.e. 2 frames). Also a continuous whole-file pass (max prob over cue windows).

Needs numpy + onnxruntime (e.g. /opt/homebrew/bin/python3.14). Usage: silero_standin.py <fixtures_dir> <out.json>
"""
import json, os, sys, wave
import numpy as np
import onnxruntime as ort

REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
MODEL = os.path.join(REPO, "apps/native/src-tauri/src/voice/assets/silero_vad.onnx")
CHUNK, CTX, SR = 512, 64, 16000


def load_wav(p):
    with wave.open(p, "rb") as w:
        assert w.getframerate() == SR and w.getnchannels() == 1
        return np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(np.float32) / 32768.0


def probs(sess, x):
    state = np.zeros((2, 1, 128), np.float32)
    ctx = np.zeros(CTX, np.float32)
    out = []
    for i in range(0, len(x), CHUNK):
        ch = x[i:i + CHUNK]
        fr = np.zeros(CTX + CHUNK, np.float32)
        fr[:CTX] = ctx
        fr[CTX:CTX + len(ch)] = ch
        ctx = fr[CHUNK:CHUNK + CTX].copy()
        p, state = sess.run(["output", "stateN"], {"input": fr[None, :], "state": state, "sr": np.array([SR], np.int64)})
        out.append(float(p.reshape(-1)[0]))
    return np.array(out)


def confirm(p, thr=0.5, need=2):
    return int((p >= thr).sum()) >= need  # live rule: accumulated frames >= 64 ms (32 ms each)


def main():
    fx, out = sys.argv[1], sys.argv[2]
    so = ort.SessionOptions(); so.intra_op_num_threads = 1
    sess = ort.InferenceSession(MODEL, so, providers=["CPUExecutionProvider"])
    man = json.load(open(os.path.join(fx, "manifest.json")))
    res = {}
    for sc in man["scenarios"]:
        if not sc.get("cues"):
            continue
        x = load_wav(os.path.join(fx, sc["file"]))
        whole = probs(sess, x)
        cues = []
        for c in sc["cues"]:
            e = c["end_ms"] * 16
            # frame alignment relative to the cue is arbitrary live: sweep 8 start offsets (0..448 samples)
            runs = []
            for off in range(0, CHUNK, 64):
                # never start inside speech that precedes the cue (mid-pause fixtures): the live pre-roll would be silence there
                bound = max([p_["end_ms"] for u in sc.get("utterances", []) for p_ in u.get("parts", []) if p_["end_ms"] <= c["start_ms"]] + [0])
                s = max(bound * 16, (c["start_ms"] - 300) * 16 - off)
                runs.append(probs(sess, x[s:e]))
            wf = whole[(c["start_ms"] * 16) // CHUNK:(e // CHUNK) + 1]
            conf = [confirm(p) for p in runs]
            cues.append({"variant": c["variant"], "max_prob": round(float(max(p.max() for p in runs)), 4),
                         "max_frames_ge_0.5": int(max((p >= 0.5).sum() for p in runs)),
                         "confirmed": bool(any(conf)), "confirmed_alignments": "%d/%d" % (sum(conf), len(conf)),
                         "max_prob_continuous": round(float(wf.max()), 4)})
        res[sc["name"]] = {"cues": cues, "max_prob": max(c["max_prob"] for c in cues),
                           "confirmed_cues": sum(c["confirmed"] for c in cues)}
    json.dump(res, open(out, "w"), indent=1)
    print("silero stand-in: %d fixtures with cues; fixtures with any confirmed cue: %d" % (len(res), sum(1 for r in res.values() if r["confirmed_cues"])))


if __name__ == "__main__":
    main()
