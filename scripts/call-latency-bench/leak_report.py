#!/usr/bin/env python3
"""Summarise the cue mic-leak test: replay.json (real Segmenter + Silero gate, replay.rs) + silero.json (confirm stand-in).
Usage: leak_report.py <workdir>   (writes leak_report.txt / leak_report.json there). Stdlib only."""
import json, os, re, sys
from collections import defaultdict

W = sys.argv[1]
man = json.load(open(os.path.join(W, "fixtures", "manifest.json")))
rep = {s["name"]: s["events"] for s in json.load(open(os.path.join(W, "replay.json")))["scenarios"]}
sil = json.load(open(os.path.join(W, "silero.json")))
sc = {s["name"]: s for s in man["scenarios"]}
words = lambda t: re.findall(r"[a-z0-9']+", t.lower())


def ev(name, kind):
    return [e for e in rep[name] if e["ev"] == kind]


def accepted_text(name):
    return " ".join(e["text"] for e in ev(name, "segment"))


lines, out = [], {"cue_only": {}, "cue_speech": {}, "mid_pause": {}}
P = lines.append
P("CUE-ONLY (10 s room noise, 6 cues/fixture). energy_onsets = real Segmenter SpeechStart (energy-only in replay.rs, no Silero confirm);")
P("silero_conf = cues where the stand-in confirm rule (>=0.5 for >=64 ms, any of 8 frame alignments) held; live_false_onsets = cue has BOTH.")
P("%-14s %9s %9s %9s %9s %9s %9s %9s" % ("fixture", "cues", "en_onsets", "segments", "sent_STT", "silero_cf", "max_prob", "LIVE_FALSE"))
for name, s in sc.items():
    if s["kind"] != "cue_only":
        continue
    starts = [e["t"] for e in ev(name, "speech_start")]
    closed = ev(name, "segment_closed")
    sent = ev(name, "segment")
    cues = s["cues"]
    live = 0
    sd = sil[name]["cues"]
    for c, d in zip(cues, sd):
        en = any(c["start_ms"] - 150 <= t <= c["end_ms"] + 900 for t in starts)
        if en and d["confirmed"]:
            live += 1
    out["cue_only"][name] = {"cues": len(cues), "energy_onsets": len(starts), "segments_closed": len(closed), "segments_sent_to_stt": len(sent),
                             "silero_confirmed_cues": sil[name]["confirmed_cues"], "max_silero_prob": sil[name]["max_prob"], "live_false_onsets": live}
    P("%-14s %9d %9d %9d %9d %9d %9.3f %9d" % (name.replace("cueonly_", ""), len(cues), len(starts), len(closed), len(sent),
                                                 sil[name]["confirmed_cues"], sil[name]["max_prob"], live))
P("")
P("CUE + SPEECH / CUE IN MID-SENTENCE PAUSE vs the same fixture without a cue (control).")
P("seg = segments closed, sent = accepted by gates, words = words in accepted transcript, same_text = transcript identical to control,")
P("d_dur = first segment duration minus control (ms; ~ +cue length would mean the cue was glued to speech), silero = stand-in confirmed/max_prob")
P("%-18s %4s %4s %6s %9s %8s %8s  %s" % ("fixture", "seg", "sent", "words", "same_text", "d_dur", "d_start", "silero"))
for name, s in sc.items():
    if s["kind"] not in ("cue_then_speech", "cue_in_pause"):
        continue
    ctl = "ctl_midpause" if s["kind"] == "cue_in_pause" else "ctl_speech_g%s" % re.search(r"_g(\d+)_", name).group(1)
    seg_c, sent_c = ev(ctl, "segment_closed"), ev(ctl, "segment")
    seg, sent = ev(name, "segment_closed"), ev(name, "segment")
    t, tc = accepted_text(name), accepted_text(ctl)
    norm = lambda x: " ".join(words(x))
    same = norm(t) == norm(tc)
    ddur = (seg[0]["duration_ms"] - seg_c[0]["duration_ms"]) if seg and seg_c else None
    st, stc = ev(name, "speech_start"), ev(ctl, "speech_start")
    dstart = (st[0]["t"] - stc[0]["t"]) if st and stc else None
    # extra closed segments are fine when they were rejected by the gates (not_voice/quiet) and never reached STT: only STT-bound output must match
    ok = len(sent) == len(sent_c) and same and len(words(t)) == len(words(tc))
    d = sil[name]
    key = "cue_speech" if s["kind"] == "cue_then_speech" else "mid_pause"
    out[key][name] = {"control": ctl, "segments": len(seg), "control_segments": len(seg_c), "sent": len(sent), "words": len(words(t)),
                      "control_words": len(words(tc)), "same_text": same, "first_seg_duration_delta_ms": ddur, "first_speech_start_delta_ms": dstart,
                      "speech_starts": len(st), "control_speech_starts": len(stc), "extra_closed_segments_filtered": len(seg) - len(seg_c), "unchanged": ok,
                      "silero_confirmed_cues": d["confirmed_cues"], "silero_max_prob": d["max_prob"], "text": t}
    P("%-18s %4d %4d %6s %9s %8s %8s  %s%s" % (name.replace("cuespeech_", "cs_").replace("midpause_", "mp_"), len(seg), len(sent),
                                              "%d/%d" % (len(words(t)), len(words(tc))), same, ddur, dstart,
                                              "%d/%.2f" % (d["confirmed_cues"], d["max_prob"]), "" if ok else "   <-- DIFFERS"))
for c in ("ctl_midpause", "ctl_speech_g150"):
    P("control %-16s segments=%d sent=%d text=%r" % (c, len(ev(c, "segment_closed")), len(ev(c, "segment")), accepted_text(c)))
open(os.path.join(W, "leak_report.txt"), "w").write("\n".join(lines) + "\n")
json.dump(out, open(os.path.join(W, "leak_report.json"), "w"), indent=1)
print("\n".join(lines))
