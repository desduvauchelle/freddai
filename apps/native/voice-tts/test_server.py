#!/usr/bin/env python3
"""End-to-end protocol test for server.py against a real voice. Stdlib only.

Run with the sidecar venv's python. It plays audio out loud.
  <venv>/bin/python test_server.py --voice-dir <dir with reference.wav + reference.txt> --tee-dir <dir>
"""
import argparse
import json
import os
import subprocess
import sys
import threading
import time
import wave
import array
import math

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL = "mlx-community/Qwen3-TTS-12Hz-0.6B-Base-8bit"
S1 = "I checked your calendar and you have two meetings tomorrow morning."
S2 = "The first one is at nine with the design team, and the second is at eleven."
S3 = "After that your afternoon is completely free, so you could finally get some focused work done."

FAILS = []


def check(name, ok, detail=""):
    print(f"{'PASS' if ok else 'FAIL'}: {name}" + (f"  [{detail}]" if detail else ""), flush=True)
    if not ok:
        FAILS.append(name)


class Server:
    def __init__(self, args, ref_audio, ref_text, tee_dir, extra=()):
        cmd = [sys.executable, os.path.join(HERE, "server.py"), "--model", args.model, "--ref-audio", ref_audio,
               "--ref-text-file", ref_text, "--streaming-interval", "1.0", *extra]
        if tee_dir:
            cmd += ["--tee-dir", tee_dir]
        self.proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.events = []          # (t, obj)
        self.bad_stdout = []      # non-JSON lines on stdout (must stay empty)
        self.cv = threading.Condition()
        self.stderr_lines = []
        threading.Thread(target=self._read_out, daemon=True).start()
        threading.Thread(target=self._read_err, daemon=True).start()

    def _read_out(self):
        for raw in self.proc.stdout:
            try:
                obj = json.loads(raw)
            except Exception:
                self.bad_stdout.append(raw)
                continue
            with self.cv:
                self.events.append((time.monotonic(), obj))
                self.cv.notify_all()

    def _read_err(self):
        for raw in self.proc.stderr:
            self.stderr_lines.append(raw.decode("utf-8", "replace").rstrip())

    def send(self, obj):
        self.send_raw(json.dumps(obj))

    def send_raw(self, line):
        self.proc.stdin.write((line + "\n").encode())
        self.proc.stdin.flush()

    def wait(self, pred, timeout, since=0):
        """First event at index >= since matching pred, or None."""
        end = time.monotonic() + timeout
        with self.cv:
            while True:
                for i in range(since, len(self.events)):
                    if pred(self.events[i][1]):
                        return i, self.events[i]
                left = end - time.monotonic()
                if left <= 0:
                    return None
                self.cv.wait(min(left, 0.1))

    def evs(self, **match):
        with self.cv:
            return [(t, e) for t, e in self.events if all(e.get(k) == v for k, v in match.items())]

    def wait_exit(self, timeout):
        try:
            return self.proc.wait(timeout)
        except subprocess.TimeoutExpired:
            return None

    def kill(self):
        if self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait()


def wav_info(path):
    with wave.open(path, "rb") as w:
        n, sr, ch, sw = w.getnframes(), w.getframerate(), w.getnchannels(), w.getsampwidth()
        raw = w.readframes(n)
    a = array.array("h")
    a.frombytes(raw)
    rms = math.sqrt(sum(x * x for x in a) / len(a)) / 32768.0 if len(a) else 0.0
    return dict(dur=n / sr, sr=sr, ch=ch, sw=sw, rms=rms)


def wav_edges_ms(path, thr=0.004):
    """(leading, trailing) milliseconds before the first / after the last sample above `thr`."""
    with wave.open(path, "rb") as w:
        a = array.array("h")
        a.frombytes(w.readframes(w.getnframes()))
        sr = w.getframerate()
    idx = [i for i, x in enumerate(a) if abs(x) / 32768.0 > thr]
    if not idx:
        return None, None
    return idx[0] / sr * 1000, (len(a) - 1 - idx[-1]) / sr * 1000


def play(srv, uid, chunks, timeout=60):
    """chunks = [(text, join)]; sends them at once + finish, waits for end. Returns events of the utterance (since the call)."""
    idx = len(srv.events)
    for i, (t, j) in enumerate(chunks):
        m = {"op": "speak", "utterance": uid, "seq": i, "text": t, "text_ts": round(time.time() * 1000.0, 1)}
        if j:
            m["join"] = j
        srv.send(m)
    srv.send({"op": "finish", "utterance": uid})
    srv.wait(lambda e: e["ev"] == "end" and e.get("utterance") == uid, timeout, since=idx)
    return [x for _, x in srv.events[idx:] if x.get("utterance") == uid]


def smooth_tests(srv, tee_dir):
    A, B = "Okay, one moment please.", "Here is the next part of the answer."
    # h. join pauses honoured on real audio, played events complete + ordered, trimmed chunks
    trims = []
    for kind, target in (("clause", 75), ("sentence", 300), ("item", 450), ("paragraph", 500)):
        evs = play(srv, f"j-{kind}", [(A, None), (B, kind)])
        pl = sorted([e for e in evs if e["ev"] == "played"], key=lambda e: e["seq"])
        gap = pl[1]["gap_before_ms"] if len(pl) == 2 else None
        print(f"  join={kind} target={target} gap_before_ms={gap}", flush=True)
        check(f"h1. join {kind}: gap_before_ms = {target} +/- 40", gap is not None and abs(gap - target) <= 40, f"{gap}")
        trims += [(e["trim_lead_ms"], e["trim_tail_ms"]) for e in pl]
    evs = play(srv, "j-default", [(A, None), (B, None)])
    pl = sorted([e for e in evs if e["ev"] == "played"], key=lambda e: e["seq"])
    check("h2. no join given -> sentence pause (300 +/- 40)", len(pl) == 2 and abs(pl[1]["gap_before_ms"] - 300) <= 40,
          f"{pl[1]['gap_before_ms'] if len(pl) == 2 else None}")
    need = {"utterance", "seq", "play_start_ts", "play_end_ts", "gap_before_ms", "underrun", "underrun_ms", "trim_lead_ms",
            "trim_tail_ms", "text_to_audio_ms", "chars", "queued_ms", "ttfa_ms", "gen_ms", "audio_ms", "rtf", "text"}
    check("h3. played: one per chunk, seq 0 and 1, all fields", [e["seq"] for e in pl] == [0, 1] and all(need <= set(e) for e in pl),
          json.dumps(sorted(need - set(pl[0]))) if pl else "none")
    check("h4. played ordered and consistent (start0 < end0 <= start1 < end1; seq0 gap None; text_to_audio > 0)",
          len(pl) == 2 and pl[0]["play_start_ts"] < pl[0]["play_end_ts"] <= pl[1]["play_start_ts"] < pl[1]["play_end_ts"]
          and pl[0]["gap_before_ms"] is None and pl[0]["text_to_audio_ms"] > 0,
          json.dumps({k: pl[0].get(k) for k in ("play_start_ts", "play_end_ts", "gap_before_ms", "text_to_audio_ms")}) if pl else "")
    kinds = [e["ev"] for e in evs]
    check("h5. event order: start before played, end last", kinds[0] in ("sentence", "start") and kinds.index("start") < kinds.index("played")
          and kinds[-1] == "end", ",".join(kinds))
    check("h6. chunks trimmed (lead and tail silence removed, reported per chunk)", sum(l for l, t in trims) >= 50 and sum(t for l, t in trims) >= 50,
          f"{[(round(l), round(t)) for l, t in trims]}")
    # i. chunk-0 stutter regression: short first clause then the rest, 5 runs, must not underrun
    n_under = 0
    for i in range(5):
        evs = play(srv, f"nu-{i}", [("Sure,", None), ("I can check that for you right now.", "clause")])
        pl = [e for e in evs if e["ev"] == "played"]
        und = [e for e in evs if e["ev"] == "underrun"]
        n_under += sum(1 for e in pl if e["underrun"]) + len(und)
        print(f"  run {i}: played={[(e['seq'], e['underrun'], e['underrun_ms'], e['gap_before_ms']) for e in sorted(pl, key=lambda e: e['seq'])]} underrun_events={len(und)}", flush=True)
    check("i. no underrun on a two-chunk utterance with a short first clause (5 runs)", n_under == 0, f"underruns={n_under}")
    # j. stop during a join pause: nothing plays afterwards, exactly one end
    uid = "stop-pause"
    for i, (t, j) in enumerate([(A, None), (B, "paragraph")]):
        srv.send({"op": "speak", "utterance": uid, "seq": i, "text": t, **({"join": j} if j else {})})
    srv.send({"op": "finish", "utterance": uid})
    p0 = srv.wait(lambda e: e["ev"] == "played" and e.get("utterance") == uid and e.get("seq") == 0, 30)
    time.sleep(0.12)   # inside the 500 ms pause
    idx = len(srv.events)
    srv.send({"op": "stop"})
    en = srv.wait(lambda e: e["ev"] == "end" and e.get("utterance") == uid, 3, since=idx)
    wav = os.path.join(tee_dir, uid + ".wav")
    time.sleep(1.2)
    s1 = os.path.getsize(wav) if os.path.isfile(wav) else -1
    time.sleep(0.8)
    s2 = os.path.getsize(wav) if os.path.isfile(wav) else -2
    late = [x for _, x in srv.events[idx:] if x.get("utterance") == uid and x["ev"] in ("start", "played", "underrun")]
    check("j1. stop during join pause: end(stopped), nothing plays afterwards", p0 is not None and en is not None
          and en[1][1]["reason"] == "stopped" and not late and s1 == s2, f"late={late} wav {s1}->{s2}")
    check("j2. exactly one end", len(srv.evs(utterance=uid, ev="end")) == 1)
    st = play(srv, "after-stop", [("Back again.", None)])
    check("j3. a new utterance right after stop works", [e["ev"] for e in st if e["ev"] in ("start", "played", "end")] == ["start", "played", "end"],
          ",".join(e["ev"] for e in st))
    # k. synth wav is trimmed
    p = os.path.join(tee_dir, "synth-trim.wav")
    idx = len(srv.events)
    srv.send({"op": "synth", "id": "st", "text": B, "path": p})
    sd = srv.wait(lambda e: e["ev"] == "synth_done" and e.get("id") == "st", 60, since=idx)
    lead, tail = wav_edges_ms(p) if sd and os.path.isfile(p) else (None, None)
    check("k1. synth wav has <= 60 ms leading and trailing silence", lead is not None and lead <= 60 and tail <= 60, f"lead={lead} tail={tail}")
    check("k2. synth_done carries trim_lead_ms / trim_tail_ms", sd is not None and "trim_lead_ms" in sd[1][1] and "trim_tail_ms" in sd[1][1],
          json.dumps(sd[1][1]) if sd else "")
    check("k3. synth emitted no played event", not [e for _, e in srv.events[idx:] if e["ev"] == "played"])


def gate_tests(args, ref_audio, ref_text, tee_dir):
    """Server told (test hook --seed-rtf) that generation runs 3x slower than playback: the stay-ahead gate engages."""
    srv = Server(args, ref_audio, ref_text, tee_dir, extra=["--seed-rtf", "3.0"])
    try:
        if srv.wait(lambda e: e["ev"] == "ready", 180) is None:
            check("l0. gate server ready", False)
            return
        long_t = S1 + " " + S2 + " " + S3
        uid = "stop-gate"
        srv.send({"op": "speak", "utterance": uid, "seq": 0, "text": long_t})
        srv.send({"op": "finish", "utterance": uid})
        time.sleep(0.8)   # generating, gate holding the audio back
        idx = len(srv.events)
        srv.send({"op": "stop"})
        en = srv.wait(lambda e: e["ev"] == "end" and e.get("utterance") == uid, 3, since=idx)
        time.sleep(2.5)
        late = [x for _, x in srv.events if x.get("utterance") == uid and x["ev"] in ("start", "played", "underrun", "behind")]
        check("l1. stop during the gate: end(stopped), nothing played, exactly one end",
              en is not None and en[1][1]["reason"] == "stopped" and not late and len(srv.evs(utterance=uid, ev="end")) == 1,
              f"late={late}")
        evs = play(srv, "gate-new", [(long_t, None)])
        kinds = [e["ev"] for e in evs]
        bh = [e for e in evs if e["ev"] == "behind"]
        check("l2. new utterance after stop-in-gate plays (start, played, end finished)", "start" in kinds and "played" in kinds
              and kinds[-1] == "end" and evs[-1]["reason"] == "finished", ",".join(kinds))
        check("l3. gate delay reported as `behind` {rtf, delay_ms} (> 250 ms)", len(bh) == 1 and bh[0]["delay_ms"] > 250 and bh[0]["rtf"] > 1,
              json.dumps(bh))
    finally:
        srv.kill()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--voice-dir", required=True)
    ap.add_argument("--tee-dir", required=True)
    ap.add_argument("--model", default=MODEL)
    args = ap.parse_args()
    ref_audio = os.path.join(args.voice_dir, "reference.wav")
    ref_text = os.path.join(args.voice_dir, "reference.txt")
    os.makedirs(args.tee_dir, exist_ok=True)
    for f in os.listdir(args.tee_dir):
        if f.endswith(".wav"):
            os.remove(os.path.join(args.tee_dir, f))
    print(f"loadavg at start: {os.getloadavg()}", flush=True)

    srv = Server(args, ref_audio, ref_text, args.tee_dir)
    try:
        # a. ready
        r = srv.wait(lambda e: e["ev"] == "ready", 180)
        check("a. ready arrives (after loading)", r is not None and srv.events[0][1]["ev"] == "loading",
              json.dumps(r[1][1]) if r else "timeout")
        if r is None:
            print("\n".join(srv.stderr_lines[-30:]))
            sys.exit(1)

        # b. two sentences sent 1 s apart, then finish
        t_send = time.monotonic()
        srv.send({"op": "speak", "utterance": "u1", "seq": 0, "text": S1})
        time.sleep(1.0)
        srv.send({"op": "speak", "utterance": "u1", "seq": 1, "text": S2})
        srv.send({"op": "finish", "utterance": "u1"})
        e = srv.wait(lambda e: e["ev"] == "end" and e.get("utterance") == "u1", 60)
        check("b1. end arrives", e is not None)
        u1 = [x for _, x in srv.evs(utterance="u1")]
        starts = [x for x in u1 if x["ev"] == "start"]
        sents = [x for x in u1 if x["ev"] == "sentence"]
        ends = [x for x in u1 if x["ev"] == "end"]
        unders = [x for x in u1 if x["ev"] == "underrun"]
        check("b2. exactly one start", len(starts) == 1)
        check("b3. two sentence events (seq 0,1)", [s["seq"] for s in sents] == [0, 1])
        check("b4. one end, reason finished", len(ends) == 1 and ends[0]["reason"] == "finished")
        check("b5. no underrun", len(unders) == 0, json.dumps(unders))
        first_audio = srv.evs(utterance="u1", ev="start")[0][0] - t_send if starts else None
        for s in sents:
            print(f"  measured seq={s['seq']} ttfa_ms={s['ttfa_ms']} gen_ms={s['gen_ms']} audio_ms={s['audio_ms']} "
                  f"rtf={s['rtf']} queued_ms={s['queued_ms']}", flush=True)
        if first_audio is not None:
            print(f"  speak -> start event: {first_audio * 1000:.0f} ms", flush=True)
        wav = os.path.join(args.tee_dir, "u1.wav")
        ok = os.path.isfile(wav)
        info = wav_info(wav) if ok else {}
        audio_s = sum(s["audio_ms"] for s in sents) / 1000
        check("b6. tee wav exists, 24k mono 16-bit", ok and (info["sr"], info["ch"], info["sw"]) == (24000, 1, 2), str(info))
        trimmed_s = sum(s.get("trim_lead_ms", 0) + s.get("trim_tail_ms", 0) for s in sents) / 1000
        check("b7. tee duration plausible (>= generated - trimmed - 0.1 s, <= generated + 3 s)", ok and audio_s - trimmed_s - 0.1 <= info["dur"] <= audio_s + 3.0,
              f"wav={info.get('dur', 0):.2f}s generated={audio_s:.2f}s trimmed={trimmed_s:.2f}s")
        check("b8. tee wav not silent (RMS > 0.01)", ok and info["rms"] > 0.01, f"rms={info.get('rms', 0):.4f}")

        # c. stop mid-playback
        srv.send({"op": "speak", "utterance": "u2", "seq": 0, "text": S1})
        srv.send({"op": "speak", "utterance": "u2", "seq": 1, "text": S2})
        srv.send({"op": "speak", "utterance": "u2", "seq": 2, "text": S3})
        srv.send({"op": "finish", "utterance": "u2"})
        st = srv.wait(lambda e: e["ev"] == "start" and e.get("utterance") == "u2", 30)
        check("c1. u2 starts", st is not None)
        time.sleep(1.5)
        idx = len(srv.events)
        t_stop = time.monotonic()
        srv.send({"op": "stop"})
        en = srv.wait(lambda e: e["ev"] == "end" and e.get("utterance") == "u2", 3, since=idx)
        lat = (en[1][0] - t_stop) * 1000 if en else None
        check("c2. end(stopped) within 500 ms of stop", en is not None and en[1][1]["reason"] == "stopped" and lat <= 500,
              f"{lat:.0f} ms" if lat is not None else "no end")
        wav2 = os.path.join(args.tee_dir, "u2.wav")
        time.sleep(1.5)
        ok2 = os.path.isfile(wav2)
        s1 = os.path.getsize(wav2) if ok2 else -1
        time.sleep(1.0)
        s2 = os.path.getsize(wav2) if ok2 else -2
        info2 = wav_info(wav2) if ok2 else {}
        played_wall = (en[1][0] - st[1][0]) if en and st else 0
        check("c3. audio stopped: tee wav final and no longer growing", ok2 and s1 == s2 and s1 > 44, f"{s1} -> {s2} bytes")
        check("c4. tee audio no longer than wall time playing (+0.3 s)", ok2 and info2["dur"] <= played_wall + 0.3,
              f"wav={info2.get('dur', 0):.2f}s wall={played_wall:.2f}s")
        late = [x for _, x in srv.events[idx:] if x.get("utterance") == "u2" and x["ev"] in ("start", "sentence", "underrun")]
        check("c5. no start/sentence/underrun for u2 after stop", not late, json.dumps(late))
        ends_u2 = srv.evs(utterance="u2", ev="end")
        check("c6. exactly one end for u2", len(ends_u2) == 1)

        # d. bad JSON keeps the server alive
        idx = len(srv.events)
        srv.send_raw("this is {not json")
        er = srv.wait(lambda e: e["ev"] == "error", 5, since=idx)
        check("d1. bad JSON -> non-fatal error", er is not None and er[1][1].get("fatal") is False and er[1][1]["code"] == "bad_json",
              json.dumps(er[1][1]) if er else "no error")
        srv.send({"op": "speak", "utterance": "u3", "seq": 0, "text": "Still here."})
        srv.send({"op": "finish", "utterance": "u3"})
        en = srv.wait(lambda e: e["ev"] == "end" and e.get("utterance") == "u3", 30, since=idx)
        check("d2. server still works after bad JSON (start + end finished)",
              en is not None and en[1][1]["reason"] == "finished" and len(srv.evs(utterance="u3", ev="start")) == 1)
        # empty utterance: finish with no sentences -> end without start
        srv.send({"op": "finish", "utterance": "u4"})
        en = srv.wait(lambda e: e["ev"] == "end" and e.get("utterance") == "u4", 5)
        check("d3. finish with zero sentences -> end finished, no start",
              en is not None and en[1][1]["reason"] == "finished" and not srv.evs(utterance="u4", ev="start"))
        check("d4. stdout carried only protocol JSON", not srv.bad_stdout, repr(srv.bad_stdout[:3]))

        # g. synth to file: no device, no start/end, valid wav; stop cancels queued synth
        idx = len(srv.events)
        open_before = sum(1 for l in srv.stderr_lines if "ev=audio_open" in l)
        synth_path = os.path.join(args.tee_dir, "synth-1.wav")
        if os.path.exists(synth_path):
            os.remove(synth_path)
        srv.send({"op": "synth", "id": "s1", "text": S1, "path": synth_path})
        sd = srv.wait(lambda e: e["ev"] == "synth_done" and e.get("id") == "s1", 60, since=idx)
        check("g1. synth_done arrives", sd is not None, json.dumps(sd[1][1]) if sd else "timeout")
        if sd:
            d = sd[1][1]
            sinfo = wav_info(synth_path) if os.path.isfile(synth_path) else {}
            print(f"  synth gen_ms={d['gen_ms']} audio_ms={d['audio_ms']} rtf={d['rtf']}", flush=True)
            check("g2. synth wav is 24k mono 16-bit", (sinfo.get("sr"), sinfo.get("ch"), sinfo.get("sw")) == (24000, 1, 2), str(sinfo))
            check("g3. synth wav not silent and duration plausible (1.5-15 s, matches audio_ms)",
                  sinfo.get("rms", 0) > 0.01 and 1.5 <= sinfo.get("dur", 0) <= 15 and abs(sinfo["dur"] * 1000 - d["audio_ms"]) < 50,
                  f"rms={sinfo.get('rms', 0):.4f} dur={sinfo.get('dur', 0):.2f}s audio_ms={d['audio_ms']}")
            check("g4. no tmp file left", not os.path.exists(synth_path + ".tmp"))
        time.sleep(0.3)
        check("g5. synth emitted no start/end events", not [e for _, e in srv.events[idx:] if e["ev"] in ("start", "end")])
        check("g6. synth did not open the audio device", sum(1 for l in srv.stderr_lines if "ev=audio_open" in l) == open_before)
        idx = len(srv.events)
        long_t = (S1 + " " + S2 + " " + S3 + " ") * 2
        for n in (2, 3, 4):
            srv.send({"op": "synth", "id": f"s{n}", "text": long_t, "path": os.path.join(args.tee_dir, f"synth-{n}.wav")})
        time.sleep(0.5)
        srv.send({"op": "stop"})
        srv.wait(lambda e: e["ev"] == "synth_cancelled" and e.get("id") == "s4", 10, since=idx)
        time.sleep(1.0)
        cancelled = sorted(e["id"] for _, e in srv.events[idx:] if e["ev"] == "synth_cancelled")
        done_after = [e["id"] for _, e in srv.events[idx:] if e["ev"] == "synth_done"]
        check("g7. stop cancels in-flight and queued synth (s2,s3,s4 each cancelled once)", cancelled == ["s2", "s3", "s4"] and not done_after,
              f"cancelled={cancelled} done={done_after}")
        srv.send({"op": "synth", "id": "s5", "text": "", "path": synth_path})
        er = srv.wait(lambda e: e["ev"] == "error" and e.get("id") == "s5", 5, since=idx)
        check("g8. empty synth text -> non-fatal synth_failed with id", er is not None and er[1][1]["code"] == "synth_failed" and er[1][1]["fatal"] is False)
        srv.send({"op": "synth", "id": "s6", "text": "Still working.", "path": os.path.join(args.tee_dir, "synth-6.wav")})
        sd = srv.wait(lambda e: e["ev"] == "synth_done" and e.get("id") == "s6", 60, since=idx)
        check("g9. synth works after stop", sd is not None)

        smooth_tests(srv, args.tee_dir)

        # e. stdin closed mid-generation
        long_text = (S1 + " " + S2 + " " + S3 + " ") * 2
        srv.send({"op": "speak", "utterance": "u5", "seq": 0, "text": long_text})
        st = srv.wait(lambda e: e["ev"] == "start" and e.get("utterance") == "u5", 30)
        t_close = time.monotonic()
        srv.proc.stdin.close()
        rc = srv.wait_exit(3)
        dt = time.monotonic() - t_close
        gen_done = bool(srv.evs(utterance="u5", ev="sentence"))
        check("e. closing stdin mid-generation -> exit within 3 s", st is not None and rc is not None and not gen_done,
              f"rc={rc} after {dt * 1000:.0f} ms, generation_finished_before_close={gen_done}")
    finally:
        srv.kill()

    gate_tests(args, ref_audio, ref_text, args.tee_dir)

    # f. missing ref file -> fatal error + non-zero exit
    bad = Server(args, os.path.join(args.voice_dir, "does-not-exist.wav"), ref_text, None)
    try:
        er = bad.wait(lambda e: e["ev"] == "error", 60)
        rc = bad.wait_exit(10)
        check("f. missing ref -> fatal error event and non-zero exit",
              er is not None and er[1][1].get("fatal") is True and rc not in (None, 0),
              f"{json.dumps(er[1][1]) if er else 'no error'} rc={rc}")
    finally:
        bad.kill()

    print(f"\n{'ALL CHECKS PASSED' if not FAILS else 'FAILED: ' + ', '.join(FAILS)}")
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    main()
