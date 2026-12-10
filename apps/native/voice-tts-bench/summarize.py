"""Summarise replay JSONs: per (reply, policy, mode) medians (min-max) over runs.  usage: summarize.py file.json [file2.json ...]"""
import json, sys, statistics as st
sys.path.insert(0, __import__("os").path.dirname(__import__("os").path.abspath(__file__)))
from common import med_rng, REPLY_ORDER
rows = []
for f in sys.argv[1:]:
    rows += json.load(open(f))["results"]
keys = []
for r in rows:
    k = (r["reply"], r["policy"], r["mode"])
    if k not in keys:
        keys.append(k)
keys.sort(key=lambda k: (k[1], k[2], REPLY_ORDER.index(k[0])))
print(f"{'reply':7}{'policy':15}{'mode':8}{'text->audio ms':22}{'gap med ms':20}{'gap max ms':20}{'rtf med':16}{'span/audio':14}{'under':8}load1")
for k in keys:
    rr = [r for r in rows if (r["reply"], r["policy"], r["mode"]) == k]
    gm = [r["median_gap_ms"] for r in rr if r["median_gap_ms"] is not None]
    gx = [r["max_gap_ms"] for r in rr if r["max_gap_ms"] is not None]
    rt = [st.median([x for x in r["rtf"] if x]) for r in rr]
    ratio = [r["play_span_ms"] / r["audio_ms"] for r in rr if r["play_span_ms"]]
    ur = sum(r["underruns"] for r in rr)
    print(f"{k[0]:7}{k[1]:15}{k[2]:8}{med_rng([r['first_text_to_audio_ms'] for r in rr]):22}{med_rng(gm):20}{med_rng(gx):20}{med_rng(rt,2):16}{med_rng(ratio,3):14}{ur:<8}{rr[0]['load_before'][0]:.1f}")
