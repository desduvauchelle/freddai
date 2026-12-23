#!/usr/bin/env python3
"""Summarise /tmp/call-latency-bench/endpoint/s<S>_t<T>/report.json into one table (config A unless noted)."""
import json, os, statistics, sys, glob, re
E = "/tmp/call-latency-bench/endpoint"
CLEAN = ["clean_question", "clean_short", "clean_stop", "two_turns", "fan_speech_10db"]
PAUSE = ["mid_pause", "long_dictation", "two_turns", "pause_600", "pause_900", "pause_1300"]
NOISE = ["fan_only", "clicks_only", "noise_onset", "tv_only"]
cfg = sys.argv[1] if len(sys.argv) > 1 else "A"
out = []
for d in sorted(glob.glob(E + "/s*_t*"), key=lambda p: tuple(int(x) for x in re.findall(r"\d+", os.path.basename(p)))):
    f = d + "/report.json"
    if not os.path.exists(f): continue
    j = json.load(open(f)); rows = {(r["scenario"], r["config"]): r for r in j["rows"]}
    lat = [m["latency_ms"] for s in CLEAN for m in rows[(s, cfg)]["msgs"] if m["latency_ms"] is not None]
    pf = {s: (rows[(s, cfg)]["messages"], rows[(s, cfg)]["expected"], [m["latency_ms"] for m in rows[(s, cfg)]["msgs"]]) for s in PAUSE}
    cuts = [s for s in PAUSE if pf[s][0] != pf[s][1]]
    noise = {s: rows[(s, cfg)]["messages"] for s in NOISE}
    d_ok = all(x["ok"] for x in j["d"]); 
    S, T = re.findall(r"\d+", os.path.basename(d))
    out.append((int(S), int(T), statistics.median(lat), max(lat), min(lat), cuts, noise, d_ok, len(j["d"]), pf, rows[("fan_speech_0db", cfg)]["messages"]))
print(f"config {cfg}   clean = {CLEAN}")
print(f"{'sil':>4} {'tgt':>4} {'med':>6} {'worst':>6} {'best':>5}  {'JL':>6}  noise-sends(fan,clk,onset,tv)  pause fixtures with msgs!=expected")
for S, T, med, worst, best, cuts, noise, d_ok, dn, pf, f0 in out:
    print(f"{S:>4} {T:>4} {med:>6.0f} {worst:>6.0f} {best:>5.0f}  {'%s/%d' % ('PASS' if d_ok else 'FAIL', dn):>6}  {tuple(noise.values())}  {[(c, pf[c][0], pf[c][1]) for c in cuts]}")
print("\nper-fixture latencies (ms), pause fixtures")
for S, T, *_r in out:
    pf = _r[-2]
    print(f"{S:>4} {T:>4} " + "  ".join(f"{k}:{pf[k][0]}msg{[round(x) if x is not None else 'split' for x in pf[k][2]]}" for k in PAUSE))
