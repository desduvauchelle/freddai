#!/usr/bin/env python3
"""Build the experiment fixture folder: the stock gen.py fixtures + 3 extra mid-sentence thinking-pause fixtures.
Usage: gen_extra.py <out_dir>   (imports gen.py without modifying it; only `say -o`, never plays audio)"""
import importlib.util, json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("gen", os.path.join(HERE, "..", "tests", "voice-replay", "gen.py"))
g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
out = sys.argv[1]
os.makedirs(out, exist_ok=True)
sys.argv = ["gen.py", out]
g.main()
mf = json.load(open(os.path.join(out, "manifest.json")))
A, B = g.scale_to(g.trim(g.say_clip(g.MID1, g.USER_VOICE)), g.USER_RMS), g.scale_to(g.trim(g.say_clip(g.MID2, g.USER_VOICE)), g.USER_RMS)
import random
for i, pause in enumerate((600, 900, 1300)):
    r = random.Random(g.SEED + 100 + i)
    sb = g.LEAD_MS + g.ms(len(A)) + pause
    x = g.quiet(g.smp(sb) + len(B) + g.smp(8000), r)
    g.put(x, A, g.LEAD_MS); g.put(x, B, sb)
    name = "pause_%d" % pause
    g.write_wav(os.path.join(out, name + ".wav"), x)
    u = {"text": g.MID1 + " " + g.MID2, "speech_start_ms": g.LEAD_MS, "last_voiced_ms": sb + g.ms(len(B))}
    mf["scenarios"].append({"name": name, "file": name + ".wav", "kind": "clean", "duration_ms": g.ms(len(x)), "expected_messages": 1,
                            "utterances": [u], "notes": "%d ms thinking pause mid-sentence; expect ONE message" % pause})
json.dump(mf, open(os.path.join(out, "manifest.json"), "w"), indent=2)
print("manifest now has %d scenarios" % len(mf["scenarios"]))
