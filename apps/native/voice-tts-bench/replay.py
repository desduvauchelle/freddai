#!/usr/bin/env python3
"""Replay a reply against the helper the way the app would, and record per-chunk metrics.

  <venv>/bin/python replay.py --policy sentence --replies ALL --runs 3 --tee-dir OUT/tee --out OUT/baseline.json

Text arrival model: stream mode = an LLM emitting `--rate` chars/s from t0, seen by the app only at polls every `--poll` ms
(first poll at t0+poll+phase); instant mode = all text at t0 (read-aloud).  Policies: see POLICIES (Chunker parameters).
`first_text_ts` = time of the first poll whose text contains something speakable (seq 0 text_ts).  text_ts of later chunks = the poll
that made them ready.  Plays aloud through the default output device.
"""
import argparse
import json
import os
import statistics
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *  # noqa

POLICIES = {
    "sentence": dict(),                                       # today: whole sentences
    "clause3": dict(first_min=3), "clause5": dict(first_min=5), "clause8": dict(first_min=8),
    "rec": dict(first_min=3, fb_n=8),
    "clause5_later": dict(first_min=5, later_min=8, later_over=22),
}


def simulate(text, mode, rate, poll_ms, phase_ms):
    """-> list of (t_rel_ms, visible_chars, done) poll events."""
    if mode == "instant":
        return [(0.0, len(text), True)]
    t_end = len(text) / rate * 1000.0
    out, k = [], 1
    while True:
        t = phase_ms + k * poll_ms
        vis = min(len(text), int(rate * t / 1000.0))
        done = t >= t_end
        out.append((float(t), vis if not done else len(text), done))
        if done:
            return out
        k += 1


def run_reply(h, name, text, policy, mode, rate, poll_ms, phase_ms, run, tag, speak_extra=None):
    uid = f"{tag}-{name}-{policy}-{mode}-r{run}"
    ch = Chunker(**POLICIES[policy]) if isinstance(policy, str) else policy
    polls = simulate(text, mode, rate, poll_ms, phase_ms)
    t0 = time.time() * 1000.0
    sent = []          # dicts
    first_text_ts = None
    seq = 0
    for (trel, vis, done) in polls:
        wait = (t0 + trel) - time.time() * 1000.0
        if wait > 0:
            time.sleep(wait / 1000.0)
        tnow = time.time() * 1000.0
        prefix = text[:vis]
        if first_text_ts is None and blocks(prefix, done):
            first_text_ts = tnow
        for (ctext, join, kind) in ch.push(prefix, done):
            msg = {"op": "speak", "utterance": uid, "seq": seq, "text": ctext, "text_ts": round(first_text_ts if seq == 0 else tnow, 1)}
            if join:
                msg["join"] = join
            msg.update(speak_extra or {})
            h.send(msg)
            sent.append({"seq": seq, "text": ctext, "join": join, "kind": kind, "sent_ts": tnow, "poll_rel_ms": trel})
            seq += 1
    h.send({"op": "finish", "utterance": uid})
    end = h.wait(lambda e: e.get("ev") == "end" and e.get("utterance") == uid, 240)
    time.sleep(0.15)
    played = {e["seq"]: e for _, e in h.evs(ev="played", utterance=uid)}
    sents = {e["seq"]: e for _, e in h.evs(ev="sentence", utterance=uid)}
    unders = [e for _, e in h.evs(ev="underrun", utterance=uid)]
    chunks = []
    for s in sent:
        p = played.get(s["seq"], {})
        g = sents.get(s["seq"], {})
        chunks.append({**s, **{k: p.get(k) for k in ("chars", "recv_ts", "queued_ms", "ttfa_ms", "gen_ms", "audio_ms", "rtf", "play_start_ts",
                                                     "play_end_ts", "gap_before_ms", "underrun", "underrun_ms", "text_to_audio_ms", "out_latency_ms")},
                       "words": len(s["text"].split())})
    ordered = [c for c in chunks if c.get("play_start_ts")]
    gaps = [c["gap_before_ms"] for c in chunks[1:] if c.get("gap_before_ms") is not None]
    # why was a gap there: chunk text sent after previous audio ended (text-limited) or text was in but audio not ready (gen-limited)
    for i in range(1, len(chunks)):
        c, pv = chunks[i], chunks[i - 1]
        if c.get("play_start_ts") and pv.get("play_end_ts"):
            c["cause"] = "text" if c["sent_ts"] > pv["play_end_ts"] - 50 else "gen"
    audio_ms = sum(c["audio_ms"] or 0 for c in chunks)
    span = (ordered[-1]["play_end_ts"] - ordered[0]["play_start_ts"]) if ordered and ordered[-1].get("play_end_ts") else None
    res = {
        "reply": name, "policy": policy if isinstance(policy, str) else "custom", "mode": mode, "run": run, "uid": uid,
        "load_before": loadavg(), "ended": bool(end), "n_chunks": len(chunks),
        "first_text_to_audio_ms": chunks[0].get("text_to_audio_ms") if chunks else None,
        "gaps_ms": gaps, "max_gap_ms": max(gaps) if gaps else None, "median_gap_ms": statistics.median(gaps) if gaps else None,
        "rtf": [c["rtf"] for c in chunks], "audio_ms": audio_ms, "play_span_ms": span,
        "total_from_first_text_ms": (ordered[-1]["play_end_ts"] - first_text_ts) if ordered and ordered[-1].get("play_end_ts") and first_text_ts else None,
        "underruns": sum(1 for c in chunks if c.get("underrun")), "underrun_ms": sum(c.get("underrun_ms") or 0 for c in chunks),
        "underrun_events": len(unders), "chunks": chunks, "text_done_rel_ms": polls[-1][0],
    }
    return res


def summary(r):
    g = r["gaps_ms"]
    return (f"{r['reply']:6} {r['policy']:14} {r['mode']:7} run{r['run']} chunks={r['n_chunks']} text->audio={r['first_text_to_audio_ms']} ms "
            f"gaps={[round(x) for x in g]} rtf={[round(x, 2) if x else x for x in r['rtf']]} span={r['play_span_ms'] and round(r['play_span_ms'])} "
            f"audio={round(r['audio_ms'])} underruns={r['underruns']}({round(r['underrun_ms'])} ms)")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--policy", default="sentence", help="comma list of " + ",".join(POLICIES))
    ap.add_argument("--replies", default="ALL")
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--mode", default="stream", choices=["stream", "instant", "both"])
    ap.add_argument("--rate", type=float, default=60.0)
    ap.add_argument("--poll", type=float, default=350.0)
    ap.add_argument("--phase", type=float, default=0.0)
    ap.add_argument("--tee-dir", default=os.path.join(OUT, "tee"))
    ap.add_argument("--out", required=True)
    ap.add_argument("--server", default=SERVER)
    ap.add_argument("--interval", type=float, default=1.0)
    ap.add_argument("--helper-arg", action="append", default=[], help="extra arg for the helper (repeatable), e.g. --helper-arg=--trim")
    ap.add_argument("--tag", default="b")
    ap.add_argument("--bg", type=int, default=0, help="number of background generation-loop processes (contention, experiment F)")
    a = ap.parse_args()
    bg = []
    if a.bg:
        import subprocess as sp
        for _ in range(a.bg):
            pr = sp.Popen([VENV_PY, os.path.join(HERE, "worker.py")], stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.DEVNULL, env={**os.environ, "HF_HUB_OFFLINE": "1"})
            pr.stdout.readline()
            pr.stdin.write(b'{"op":"loop"}\n')
            pr.stdin.flush()
            bg.append(pr)
        time.sleep(3)
    names = REPLY_ORDER if a.replies == "ALL" else a.replies.split(",")
    modes = ["stream", "instant"] if a.mode == "both" else [a.mode]
    h = Helper(a.server, args=a.helper_arg, tee_dir=a.tee_dir, interval=a.interval, log_path=a.out + ".stderr.log")
    # warm: one throwaway utterance so first-run effects do not land in the numbers
    h.send({"op": "speak", "utterance": "warm", "seq": 0, "text": "Warming up the voice."})
    h.send({"op": "finish", "utterance": "warm"})
    h.wait(lambda e: e.get("ev") == "end" and e.get("utterance") == "warm", 60)
    results = []
    for pol in a.policy.split(","):
        for mode in modes:
            for name in names:
                lb = uptime()
                batch = []
                for run in range(1, a.runs + 1):
                    r = run_reply(h, name, REPLIES[name], pol, mode, a.rate, a.poll, a.phase, run, a.tag)
                    r["uptime_before_batch"] = lb
                    batch.append(r)
                    print(summary(r), flush=True)
                    time.sleep(0.8)
                results += batch
                with open(a.out, "w") as f:
                    json.dump({"args": vars(a), "results": results}, f, indent=1)
    h.close()
    for pr in bg:
        pr.kill()


if __name__ == "__main__":
    main()
