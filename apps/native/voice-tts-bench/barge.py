#!/usr/bin/env python3
"""Experiment G: barge-in. 5 chunks queued for utterance A (some generated and queued for playback, one generating, rest pending);
send `stop` at offset T after the first audio; immediately speak utterance B. Measures stop->end latency, how long the generation
thread stays busy (B's queued_ms), audio samples written to the tee after the stop request, and whether anything plays afterwards.
  <venv>/bin/python barge.py --out OUT/barge.json [--server path]"""
import argparse, json, os, sys, time, wave
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *  # noqa

LONGS = speakable_sentences(REPLIES["LONG"])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--server", default=SERVER)
    ap.add_argument("--offsets", default="2.5,4.0,6.0")
    ap.add_argument("--reps", type=int, default=2)
    a = ap.parse_args()
    tee = os.path.join(OUT, "tee", "barge")
    os.makedirs(tee, exist_ok=True)
    h = Helper(a.server, tee_dir=tee, interval=1.0)
    res = []
    for off in [float(x) for x in a.offsets.split(",")]:
        for rep in range(a.reps):
            ua, ub = f"A{off}-{rep}", f"B{off}-{rep}"
            for i, t in enumerate(LONGS[:5]):
                h.send({"op": "speak", "utterance": ua, "seq": i, "text": t})
            st = h.wait(lambda e: e.get("ev") == "start" and e.get("utterance") == ua, 30)
            t_start = [t for t, e in h.evs(ev="start", utterance=ua)][0]
            wait = t_start + off * 1000 - time.time() * 1000
            if wait > 0:
                time.sleep(wait / 1000)
            n_ev = len(h.events)
            n_sent_before = len(h.evs(ev="sentence", utterance=ua))
            t_stop = time.time() * 1000
            h.send({"op": "stop"})
            h.send({"op": "speak", "utterance": ub, "seq": 0, "text": "Okay, that is done."})
            h.send({"op": "finish", "utterance": ub})
            en = h.wait(lambda e: e.get("ev") == "end" and e.get("utterance") == ua, 10, since=n_ev)
            t_end_a = [t for t, e in h.evs(ev="end", utterance=ua)][0]
            h.wait(lambda e: e.get("ev") == "played" and e.get("utterance") == ub, 30, since=n_ev)
            time.sleep(1.0)
            sb = [e for _, e in h.evs(ev="sentence", utterance=ub)]
            pb = [e for _, e in h.evs(ev="played", utterance=ub)]
            wav = os.path.join(tee, f"{ua}.wav")
            time.sleep(1.5)
            sz1 = os.path.getsize(wav)
            time.sleep(1.0)
            sz2 = os.path.getsize(wav)
            with wave.open(wav) as w:
                tee_s = w.getnframes() / SR
            first_play = [e for _, e in h.evs(ev="played", utterance=ua)]
            t_first_audio = None
            ps = h.evs(ev="start", utterance=ua)[0][0]
            # samples the device callback consumed after the stop request: tee length minus the wall time from first audio to stop
            wall_to_stop_s = (t_stop - ps) / 1000
            late_events = [e for t, e in h.events[n_ev:] if e.get("utterance") == ua and e.get("ev") in ("start", "sentence", "underrun", "played")]
            res.append({"offset_s": off, "rep": rep, "stop_to_end_ms": t_end_a - t_stop, "sentences_done_before_stop": n_sent_before,
                        "gen_thread_busy_after_stop_ms(B queued_ms)": sb[0]["queued_ms"] if sb else None, "B_ttfa_ms": sb[0]["ttfa_ms"] if sb else None,
                        "B_stop_to_first_audio_ms": (pb[0]["play_start_ts"] - t_stop) if pb else None,
                        "tee_seconds": tee_s, "wall_first_audio_to_stop_s": wall_to_stop_s, "tee_minus_wall_ms(samples written after stop, approx)": (tee_s - wall_to_stop_s) * 1000,
                        "tee_grew_after_end": sz2 != sz1, "late_events_for_A": late_events})
            print(json.dumps({k: v for k, v in res[-1].items() if k != "late_events_for_A"}), flush=True)
            time.sleep(1)
    h.close()
    json.dump(res, open(a.out, "w"), indent=1)


main()
