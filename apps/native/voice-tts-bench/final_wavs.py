#!/usr/bin/env python3
"""Final A/B wavs for MEDIUM and LONG: baseline (sentence chunks, raw audio + 150 ms) vs recommended (clause-first chunker, trimmed edges,
8 ms fades, controlled pauses), assembled from generated chunk audio (not recorded from playback). Plus transcription WER of each."""
import json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *  # noqa
from gen import Gen

P = {"clause": 75, "sentence": 300, "paragraph": 500, "item": 450}
g = Gen()
d = os.path.join(OUT, "final")
files, meta = [], {}
for name in ("MEDIUM", "LONG"):
    for label, ch, rec in (("baseline", Chunker(), False), ("recommended", Chunker(first_min=3, fb_n=8), True)):
        cs = ch.push(REPLIES[name], True)
        parts, texts = [], []
        for i, (t, j, kind) in enumerate(cs):
            r = g.gen(t, 0.5 if (rec and i == 0) else 1.0)
            a = r["audio"]
            if rec:
                a = fade(trim_silence(a, 15, 40), 8)
            if i:
                parts.append(silence(P.get(j, 300) if rec else 150))
            parts.append(a)
            texts.append(t)
        p = os.path.join(d, f"{name}_{label}.wav")
        write_wav(p, np.concatenate(parts))
        files.append((name, label, p, " ".join(texts)))
        meta[f"{name}_{label}"] = {"chunks": [(t, j, k) for t, j, k in cs], "dur_s": sum(len(x) for x in parts) / SR}
        print(name, label, round(meta[f"{name}_{label}"]["dur_s"], 1), "s", len(cs), "chunks", flush=True)
tr = transcribe([f[2] for f in files])
for name, label, p, ref in files:
    wr, e, n, ops = wer(ref, tr[p])
    meta[f"{name}_{label}"].update({"wer": wr, "hyp": tr[p], "bad_ops": [[o[0], o[2], o[3]] for o in ops if o[0] != "ok"]})
    print(name, label, "WER", round(wr, 3), [[o[0], o[2], o[3]] for o in ops if o[0] != "ok"])
json.dump(meta, open(os.path.join(OUT, "final_wavs.json"), "w"), indent=1)
