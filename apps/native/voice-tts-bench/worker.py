#!/usr/bin/env python3
"""A bare generation worker (own process, own model) for the parallelism and contention experiments.
stdin: {"id","text","interval","temperature","seed","out"?}  stdout: {"ev":"ready"|"done",...}.  {"op":"loop"} runs a busy generation loop until killed (contention)."""
import json
import sys
import time

sys.path.insert(0, __import__("os").path.dirname(__import__("os").path.abspath(__file__)))
from gen import Gen, rss_mb
from common import write_wav

g = Gen()
print(json.dumps({"ev": "ready", "rss_mb": rss_mb(), "peak_mb": g.peak_mb(True)}), flush=True)
for line in sys.stdin:
    c = json.loads(line)
    if c.get("op") == "loop":
        while True:
            g.gen("This is a background load generator that keeps the graphics processor busy for a while.", 1.0)
    t = time.time() * 1000
    r = g.gen(c["text"], c.get("interval", 1.0), c.get("seed"), c.get("temperature"))
    if c.get("out"):
        write_wav(c["out"], r["audio"])
    print(json.dumps({"ev": "done", "id": c["id"], "start_ts": t, "end_ts": time.time() * 1000, "ttfa_ms": r["ttfa_ms"], "gen_ms": r["gen_ms"],
                      "audio_ms": r["audio_ms"], "rtf": r["rtf"], "rss_mb": rss_mb(), "peak_mb": g.peak_mb()}), flush=True)
