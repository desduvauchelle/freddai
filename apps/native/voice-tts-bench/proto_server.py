#!/usr/bin/env python3
"""EXPERIMENTAL COPY of ../voice-tts/server.py for the smoothness bench (NOT shipped): adds per-position streaming interval, edge trim,
controlled pauses, fades, seed/temperature and a behind-schedule playback gate, all behind flags. Same protocol as server.py plus an
optional `join` on speak (clause|sentence|paragraph|item = the join BEFORE this chunk).

Freddai local TTS sidecar: a warm Qwen3-TTS (mlx-audio) process driven by newline-delimited JSON.

stdin  : commands  {"op":"speak"|"finish"|"synth"|"stop"|"shutdown", ...}
stdout : events    {"ev":"loading"|"ready"|"start"|"sentence"|"underrun"|"end"|"synth_done"|"synth_cancelled"|"error", ...}
stderr : structured logs (ts=... ev=... key=value) and any library noise

Threads: main = model load + warm-up + generation (MLX state is per-thread, so all MLX work stays here);
reader = stdin commands; events = start/end/underrun events, tee wav writing, idle stream close;
PortAudio callback = drains the playback queue. See README.md for the protocol.
"""
import os

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"

import argparse
import json
import queue
import re
import signal
import subprocess
import sys
import threading
import time
import wave
from collections import deque
from datetime import datetime

# Protocol lines go to a private dup of the real stdout; fd 1 itself is pointed at stderr so that
# library prints (tqdm, print, C-level writes) can never corrupt the protocol stream.
_PROTO = os.fdopen(os.dup(1), "w", buffering=1, encoding="utf-8")
os.dup2(2, 1)
sys.stdout = sys.stderr

SR = 24000
PAUSE_S = 0.15          # natural pause between sentences of one utterance
IDLE_CLOSE_S = 1.5      # close the audio device after this long with nothing to play

_emit_lock = threading.Lock()
_log_lock = threading.Lock()
T_START = time.monotonic()
import types
OPT = types.SimpleNamespace(interval0=None, interval_rest=None, trim=False, pauses=None, fade_ms=0.0, seed=None, temperature=None, gate=False,
                            hold_ms=350.0, virtual=False, vlat_ms=50.0, keep_lead_ms=15.0, keep_tail_ms=40.0, spc_init=0.062, ema=None, spc=None)
ABS_SIL = 0.003   # frame rms (10 ms) below this counts as silence for trimming (about -50 dBFS)


def now():
    return time.monotonic()


def log(ev, **kv):
    parts = [f"ts={datetime.now().isoformat(timespec='milliseconds')}", f"ev={ev}"]
    for k, v in kv.items():
        s = v if isinstance(v, str) else json.dumps(v, default=str)
        if isinstance(v, str) and (" " in v or "=" in v or not v):
            s = json.dumps(v)
        parts.append(f"{k}={s}")
    with _log_lock:
        try:
            sys.stderr.write(" ".join(parts) + "\n")
            sys.stderr.flush()
        except Exception:
            pass


def emit(ev, _log=None, **fields):
    """`_log` overrides fields in the stderr line only (e.g. truncated text)."""
    obj = {"ev": ev, **fields}
    line = json.dumps(obj, separators=(",", ":"))
    with _emit_lock:
        try:
            _PROTO.write(line + "\n")
            _PROTO.flush()
        except (BrokenPipeError, ValueError, OSError):
            os._exit(0)  # parent is gone
    log(ev, **({**fields, **_log} if _log else fields))


def emit_error(code, message, utterance=None, fatal=False):
    emit("error", code=code, message=message, utterance=utterance, fatal=fatal)
    if fatal:
        hard_exit(1)


def rss_mb():
    try:
        out = subprocess.check_output(["ps", "-o", "rss=", "-p", str(os.getpid())], timeout=2)
        return round(int(out.strip()) / 1024, 1)
    except Exception:
        return None


# ---------------------------------------------------------------------------------------------
# Shared state. One lock (L) guards utterances + playback queue; the callback holds it only briefly.
# ---------------------------------------------------------------------------------------------
L = threading.Lock()
CV = threading.Condition(L)
EVENTS = queue.SimpleQueue()   # items consumed by events_loop


class Utt:
    def __init__(self, uid):
        self.id = uid
        self.pending = []          # [(seq, text, t_enqueued)] kept sorted by seq
        self.finished = False      # `finish` received
        self.dead = False          # stopped / device failure: drop everything
        self.started = False       # first audio popped by the device callback
        self.n_gen = 0             # sentences generated so far
        self.done_marked = False   # utt_done queued
        self.ended = False         # `end` emitted (owned by events thread)
        self.tee = None            # wave.Wave_write
        self.vcur = None           # virtual playback: monotonic time when queued audio ends
        self.vprev_end = None
        self.vrec = {}
        self.gen_info = {}         # seq -> generation-side chunk metrics, merged with playback metrics in `played`


UTTS = {}           # id -> Utt
ORDER = []          # arrival order of live utterances
CLOSED_IDS = set()  # ids that already ended


class SynthReq:
    """A `synth` request: render text to a wav file, no audio device. Guarded by L; shares the generation thread."""
    def __init__(self, sid, text, path):
        self.id, self.text, self.path = sid, text, path
        self.t_enq = now()
        self.cancelled = False


SYNTHQ = deque()        # pending SynthReq (FIFO)
CURRENT_SYNTH = None    # SynthReq being generated right now (under L)


class Item:
    __slots__ = ("kind", "utt", "seq", "data", "silence")

    def __init__(self, kind, utt, seq=None, data=None, silence=False):
        self.kind, self.utt, self.seq, self.data, self.silence = kind, utt, seq, data, silence


class Player:
    """Playback queue + callback OutputStream. All fields guarded by L."""

    def __init__(self, tee_enabled):
        self.q = deque()
        self.cur = None            # Item being copied out
        self.pos = 0
        self.cur_utt = None        # utterance whose audio the device is currently playing
        self.cur_sentence = None   # (utt, seq) between its first pcm and its sentence mark
        self.starved_since = None
        self.stream = None
        self.idle_since = now()
        self.tee = tee_enabled
        # per-chunk playback measurement (callback thread, under L)
        self.rec = {}              # (utt, seq) -> {start_ts, gap_ms, under_ms, under_n}
        self.sil = 0               # silent samples output since the previous chunk's last sample
        self.had_prev = False      # a chunk of the current utterance has already played
        self.last_end_ts = None    # epoch ms when the last non-silent sample leaves the device

    # -- helpers (call with L held) --
    def busy(self):
        return bool(self.q) or self.cur is not None

    # -- stream lifecycle (called WITHOUT L held; opening can be slow) --
    def ensure_stream(self):
        import sounddevice as sd
        with L:
            if self.stream is not None:
                self.idle_since = now()
                return
        s = sd.OutputStream(samplerate=SR, channels=1, dtype="float32", callback=self._cb, latency=0.1)
        s.start()
        with L:
            if self.stream is None:
                self.stream = s
                self.idle_since = now()
                s = None
        if s is not None:  # lost a race with another opener
            s.close()
        log("audio_open", samplerate=SR)

    def close_if_idle(self):
        with L:
            if self.stream is None or self.busy() or now() - self.idle_since < IDLE_CLOSE_S:
                return
            s, self.stream = self.stream, None
        try:
            s.stop()
            s.close()
        except Exception as e:
            log("audio_close_failed", error=repr(e))
        log("audio_closed", reason="idle")

    def abort_stream(self, s):
        if s is None:
            return
        try:
            s.abort()
            s.close()
        except Exception as e:
            log("audio_abort_failed", error=repr(e))

    # -- PortAudio callback --
    def _cb(self, outdata, frames, time_info, status):
        out = outdata[:, 0]
        n = 0
        evs = []
        wall_ms = time.time() * 1000.0
        try:
            dac = float(time_info.outputBufferDacTime - time_info.currentTime)
            if not (0.0 <= dac <= 1.0):
                dac = 0.0
        except Exception:
            dac = 0.0
        with L:
            if status:
                evs.append(("log", "audio_status", {"status": str(status)}))
            while n < frames:
                if self.cur is None:
                    if not self.q:
                        break
                    it = self.q.popleft()
                    if it.kind == "mark":
                        self._on_mark(it, evs)
                        continue
                    self.cur, self.pos = it, 0
                    self.cur_utt = it.utt
                    if not it.silence:
                        if not it.utt.started:
                            it.utt.started = True
                            evs.append(("start", it.utt))
                        key = (it.utt, it.seq)
                        if key not in self.rec:
                            self.rec[key] = {"start_ts": round(wall_ms + (n / SR + dac) * 1000.0, 1),
                                             "gap_ms": round(self.sil / SR * 1000.0, 1) if self.had_prev else None,
                                             "under_ms": 0.0, "under_n": 0, "out_latency_ms": round(dac * 1000.0, 1)}
                            self.sil = 0
                        self.had_prev = True
                        if self.cur_sentence != key:
                            self.cur_sentence = key
                        if self.starved_since is not None:
                            gap = (now() - self.starved_since) * 1000
                            self.starved_since = None
                            evs.append(("underrun", it.utt, it.seq, gap))
                d = self.cur.data
                take = min(frames - n, len(d) - self.pos)
                out[n:n + take] = d[self.pos:self.pos + take]
                if self.cur.silence:
                    if self.had_prev:
                        self.sil += take
                else:
                    self.last_end_ts = wall_ms + ((n + take) / SR + dac) * 1000.0
                if self.tee:
                    evs.append(("tee", self.cur.utt, d[self.pos:self.pos + take].copy()))
                n += take
                self.pos += take
                if self.pos >= len(d):
                    self.cur = None
            if n < frames:
                out[n:] = 0
                if self.cur_sentence is not None:
                    r = self.rec.get(self.cur_sentence)
                    if r is not None:
                        r["under_ms"] += (frames - n) / SR * 1000.0
                        if self.starved_since is None:
                            r["under_n"] += 1
                elif self.had_prev:
                    self.sil += frames - n
                if self.cur_sentence is not None and self.starved_since is None:
                    self.starved_since = now()
                if self.tee and self.cur_utt is not None:
                    import numpy as np
                    evs.append(("tee", self.cur_utt, np.zeros(frames - n, np.float32)))
            if self.busy():
                self.idle_since = now()
            else:
                self.idle_since = self.idle_since if n == 0 else now()
        for e in evs:
            EVENTS.put(e)

    def _on_mark(self, it, evs):
        if it.kind == "mark" and it.data == "sentence":
            if self.starved_since is not None:  # sentence ended while starved: report the gap
                gap = (now() - self.starved_since) * 1000
                self.starved_since = None
                evs.append(("underrun", it.utt, it.seq, gap))
            self.cur_sentence = None
            r = self.rec.pop((it.utt, it.seq), None)
            if r is not None:
                r["end_ts"] = round(self.last_end_ts, 1) if self.last_end_ts else None
                evs.append(("played", it.utt, it.seq, r))
        elif it.data == "utterance":
            self.cur_sentence = None
            self.cur_utt = None
            self.had_prev = False
            self.sil = 0
            evs.append(("end", it.utt, "finished"))


PLAYER = None


# ---------------------------------------------------------------------------------------------
# Events thread: start/end/underrun, tee wav writing, idle device close
# ---------------------------------------------------------------------------------------------
def safe_name(uid):
    return re.sub(r"[^A-Za-z0-9._-]", "_", uid)[:120] or "utterance"


def events_loop(tee_dir):
    import numpy as np
    while True:
        try:
            e = EVENTS.get(timeout=0.25)
        except queue.Empty:
            PLAYER.close_if_idle()
            continue
        try:
            kind = e[0]
            if kind == "start":
                emit("start", utterance=e[1].id)
            elif kind == "underrun":
                emit("underrun", utterance=e[1].id, seq=e[2], gap_ms=round(e[3], 1))
            elif kind == "log":
                log(e[1], **e[2])
            elif kind == "played":
                u, seq, r = e[1], e[2], e[3]
                with L:
                    g = u.gen_info.pop(seq, {})
                f = {**g, **r}
                f["play_start_ts"] = f.pop("start_ts")
                f["play_end_ts"] = f.pop("end_ts", None)
                f["gap_before_ms"] = f.pop("gap_ms")
                f["underrun"] = f.pop("under_n") > 0
                f["underrun_ms"] = round(f.pop("under_ms"), 1)
                if f.get("text_ts") is not None:
                    f["text_to_audio_ms"] = round(f["play_start_ts"] - f["text_ts"], 1)
                text = f.pop("text", "")
                emit("played", utterance=u.id, seq=seq, text=text, _log={"text": text[:80]}, **f)
            elif kind == "tee":
                u = e[1]
                if tee_dir and not u.ended:
                    if u.tee is None:
                        w = wave.open(os.path.join(tee_dir, safe_name(u.id) + ".wav"), "wb")
                        w.setnchannels(1)
                        w.setsampwidth(2)
                        w.setframerate(SR)
                        u.tee = w
                    pcm = (np.clip(e[2], -1.0, 1.0) * 32767.0).astype("<i2")
                    u.tee.writeframes(pcm.tobytes())
            elif kind == "end":
                u, reason = e[1], e[2]
                if u.ended:
                    continue
                u.ended = True
                if u.tee is not None:
                    u.tee.close()
                    u.tee = None
                with L:
                    CLOSED_IDS.add(u.id)
                    UTTS.pop(u.id, None)
                    if u in ORDER:
                        ORDER.remove(u)
                emit("end", utterance=u.id, reason=reason)
            elif kind == "flush":
                e[1].set()
        except Exception as ex:
            emit_error("events_failed", f"events thread: {ex!r}", fatal=False)


# ---------------------------------------------------------------------------------------------
# Exit paths
# ---------------------------------------------------------------------------------------------
def hard_exit(code):
    """Leave immediately, even mid-generation. Closes the device and tee files best-effort."""
    def _cleanup():
        try:
            with L:
                s = PLAYER.stream if PLAYER else None
                if PLAYER:
                    PLAYER.stream = None
            if PLAYER:
                PLAYER.abort_stream(s)
            for u in list(UTTS.values()):
                if u.tee is not None:
                    u.tee.close()
        except Exception:
            pass
    t = threading.Thread(target=_cleanup, daemon=True)
    t.start()
    t.join(0.7)
    try:
        sys.stderr.flush()
    except Exception:
        pass
    os._exit(code)


def do_stop(reason="stopped"):
    """Barge-in: silence the device now, drop everything, emit `end` for every open utterance."""
    with L:
        s = PLAYER.stream
        PLAYER.stream = None
        PLAYER.q.clear()
        PLAYER.cur = None
        PLAYER.cur_utt = None
        PLAYER.cur_sentence = None
        PLAYER.starved_since = None
        PLAYER.rec.clear()
        PLAYER.had_prev = False
        PLAYER.sil = 0
        to_end = []
        for u in UTTS.values():
            if not u.ended:
                u.dead = True
                u.pending.clear()
                to_end.append(u)
        cancelled = list(SYNTHQ)
        SYNTHQ.clear()
        if CURRENT_SYNTH is not None:
            CURRENT_SYNTH.cancelled = True   # generation loop notices between chunks and emits synth_cancelled
        CV.notify_all()
    for r in cancelled:
        emit("synth_cancelled", id=r.id)
    PLAYER.abort_stream(s)  # blocks until the callback is done, so tee order is consistent
    for u in to_end:
        EVENTS.put(("end", u, reason))
    log("stop", utterances=[u.id for u in to_end])


def flush_events(timeout=1.0):
    ev = threading.Event()
    EVENTS.put(("flush", ev))
    ev.wait(timeout)


# ---------------------------------------------------------------------------------------------
# Reader thread
# ---------------------------------------------------------------------------------------------
def handle_command(cmd):
    op = cmd.get("op")
    if op == "speak":
        uid, seq, text = cmd.get("utterance"), cmd.get("seq"), cmd.get("text")
        if not isinstance(uid, str) or not isinstance(seq, int) or isinstance(seq, bool) or not isinstance(text, str):
            return emit_error("bad_command", "speak needs string utterance, int seq, string text", uid if isinstance(uid, str) else None)
        if not text.strip():
            return emit_error("bad_command", "speak text is empty", uid)
        with L:
            if uid in CLOSED_IDS:
                log("ignored", op="speak", utterance=uid, reason="utterance_closed")
                return
            u = UTTS.get(uid)
            if u is None:
                u = UTTS[uid] = Utt(uid)
                ORDER.append(u)
            if u.dead or u.finished:
                log("ignored", op="speak", utterance=uid, reason="utterance_dead_or_finished")
                return
            text_ts = cmd.get("text_ts")
            if isinstance(text_ts, bool) or not isinstance(text_ts, (int, float)):
                text_ts = None
            u.pending.append((seq, text.strip(), now(), {"recv_ts": round(time.time() * 1000.0, 1), "text_ts": text_ts, "join": cmd.get("join")}))
            u.pending.sort(key=lambda p: p[0])
            CV.notify_all()
    elif op == "finish":
        uid = cmd.get("utterance")
        if not isinstance(uid, str):
            return emit_error("bad_command", "finish needs string utterance", None)
        with L:
            if uid in CLOSED_IDS:
                log("ignored", op="finish", utterance=uid, reason="utterance_closed")
                return
            u = UTTS.get(uid)
            if u is None:
                u = UTTS[uid] = Utt(uid)
                ORDER.append(u)
            u.finished = True
            CV.notify_all()
    elif op == "synth":
        sid, text, path = cmd.get("id"), cmd.get("text"), cmd.get("path")
        sid_ok = sid if isinstance(sid, str) else None
        if not isinstance(sid, str) or not isinstance(text, str) or not isinstance(path, str):
            return emit("error", code="bad_command", message="synth needs string id, text and path", id=sid_ok, fatal=False)
        if not text.strip():
            return emit("error", code="synth_failed", message="synth text is empty", id=sid, fatal=False)
        if not os.path.isabs(path):
            return emit("error", code="synth_failed", message="synth path must be absolute", id=sid, fatal=False)
        with L:
            SYNTHQ.append(SynthReq(sid, text.strip(), path))
            CV.notify_all()
    elif op == "stop":
        do_stop()
    elif op == "shutdown":
        do_stop()
        flush_events(1.0)
        log("shutdown")
        hard_exit(0)
    else:
        emit_error("unknown_op", f"unknown op {op!r}", cmd.get("utterance") if isinstance(cmd.get("utterance"), str) else None)


def reader_loop():
    stdin = sys.stdin.buffer
    while True:
        raw = stdin.readline()
        if not raw:
            log("stdin_eof")
            hard_exit(0)
        line = raw.decode("utf-8", errors="replace").strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
        except json.JSONDecodeError as e:
            emit_error("bad_json", f"invalid JSON: {e}", fatal=False)
            continue
        if not isinstance(cmd, dict):
            emit_error("bad_json", "command must be a JSON object", fatal=False)
            continue
        try:
            handle_command(cmd)
        except Exception as e:
            emit_error("command_failed", f"{cmd.get('op')}: {e!r}", fatal=False)


# ---------------------------------------------------------------------------------------------
# Generation (main thread)
# ---------------------------------------------------------------------------------------------
def pick_job():
    """Under L. Next sentence from the oldest utterance that has one pending."""
    global CURRENT_SYNTH
    cand = None
    for u in ORDER:
        if u.pending and not u.dead:
            cand = u
            break
    # strict FIFO between synth requests and speak sentences: whichever was enqueued first goes first
    if SYNTHQ and (cand is None or SYNTHQ[0].t_enq <= cand.pending[0][2]):
        req = SYNTHQ.popleft()
        CURRENT_SYNTH = req
        return ("synth", req)
    if cand is not None:
        seq, text, t_enq, meta = cand.pending.pop(0)
        return ("speak", cand, seq, text, t_enq, meta)
    return None


def finalize_ready():
    """Under L. Queue the end-of-utterance mark for finished, fully generated utterances."""
    did = False
    for u in ORDER:
        if u.finished and not u.pending and not u.done_marked and not u.dead:
            u.done_marked = True
            if PLAYER.busy():
                PLAYER.q.append(Item("mark", u, data="utterance"))
            else:
                EVENTS.put(("end", u, "finished"))  # nothing playing: no need to go through the device
            did = True
    return did


_EPOCH_OFF = time.time() * 1000.0 - time.monotonic() * 1000.0


def vput(u, seq, data, first_chunk, pause_s):
    """Virtual playback (--virtual): no audio device. The playhead is a clock: audio plays back-to-back from its availability time;
    a piece that becomes available after the playhead needs it is an underrun (mid-chunk) or a gap (first piece of a chunk)."""
    a = now()
    dur = len(data) / SR
    with L:
        if u.dead:
            return False
        if first_chunk:
            if u.vcur is not None and u.vcur > a:
                u.vcur += pause_s       # the pause item the real player inserts when it is still busy
            start = max(u.vcur if u.vcur is not None else a, a)
            gap = (start - u.vprev_end) * 1000.0 if u.vprev_end is not None else None
            u.vrec[seq] = {"start": start, "gap_ms": gap, "under_ms": 0.0, "under_n": 0}
            u.vcur = start + dur
        else:
            r = u.vrec[seq]
            if a > u.vcur:
                r["under_ms"] += (a - u.vcur) * 1000.0
                r["under_n"] += 1
                u.vcur = a
            u.vcur += dur
    return True


def vmark(u, seq):
    r = u.vrec.pop(seq, None)
    if r is None:
        return
    u.vprev_end = u.vcur
    ep = lambda t: round(_EPOCH_OFF + t * 1000.0 + OPT.vlat_ms, 1)
    EVENTS.put(("played", u, seq, {"start_ts": ep(r["start"]), "gap_ms": None if r["gap_ms"] is None else round(r["gap_ms"], 1),
                                  "under_ms": r["under_ms"], "under_n": r["under_n"], "end_ts": ep(u.vcur), "out_latency_ms": OPT.vlat_ms}))
    if not u.started:
        u.started = True
        EVENTS.put(("start", u))


def put_audio(u, seq, data, first_chunk, pause_s=PAUSE_S):
    """Queue PCM for playback unless the utterance was stopped. Returns False if it was."""
    if OPT.virtual:
        return vput(u, seq, data, first_chunk, pause_s)
    with L:
        if u.dead:
            return False
        if first_chunk and u.n_gen > 0 and PLAYER.busy():
            import numpy as np
            PLAYER.q.append(Item("pcm", u, data=np.zeros(int(pause_s * SR), np.float32), silence=True))
        PLAYER.q.append(Item("pcm", u, seq, data))
        PLAYER.idle_since = now()
    return True


def kill_utterance(u, reason):
    with L:
        u.dead = True
        u.pending.clear()
    EVENTS.put(("end", u, reason))


def run_synth_job(model, ref_audio, ref_text, interval, req):
    """Render a whole text to `req.path` (tmp + atomic rename). Never touches the audio device."""
    global CURRENT_SYNTH
    import numpy as np
    t0 = now()
    chunks = []
    gen = None
    err = None
    try:
        gen = model.generate(req.text, ref_audio=ref_audio, ref_text=ref_text, stream=True, streaming_interval=interval)
        for r in gen:
            if req.cancelled:
                break
            a = np.array(r.audio, dtype=np.float32).reshape(-1)
            if a.size:
                chunks.append(a)
    except Exception as e:
        err = f"{type(e).__name__}: {e}"
    finally:
        close = getattr(gen, "close", None)
        if close:
            try:
                close()
            except Exception as e:
                log("gen_close_failed", error=repr(e))
    with L:
        CURRENT_SYNTH = None
    if req.cancelled:
        emit("synth_cancelled", id=req.id)
        return
    if err is None and not chunks:
        err = "no audio generated"
    if err is None:
        tmp = req.path + ".tmp"
        try:
            audio = np.concatenate(chunks)
            pcm = (np.clip(audio, -1.0, 1.0) * 32767.0).astype("<i2")
            os.makedirs(os.path.dirname(req.path), exist_ok=True)
            with wave.open(tmp, "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(SR)
                w.writeframes(pcm.tobytes())
            os.replace(tmp, req.path)
        except Exception as e:
            err = f"write failed: {type(e).__name__}: {e}"
            try:
                os.remove(tmp)
            except OSError:
                pass
    if err is not None:
        emit("error", code="synth_failed", message=err, id=req.id, fatal=False)
        return
    gen_ms = (now() - t0) * 1000
    audio_ms = pcm.size / SR * 1000
    emit("synth_done", id=req.id, path=req.path, audio_ms=round(audio_ms, 1), gen_ms=round(gen_ms, 1),
         rtf=round(gen_ms / audio_ms, 3) if audio_ms else None)


class ChunkOut:
    """Per-chunk output stage: leading-silence trim, trailing-silence trim via a hold-back, edge fades, behind-schedule gate."""

    def __init__(self, u, seq, join, est_audio_s):
        import numpy as np
        self.np = np
        self.u, self.seq, self.join = u, seq, join
        self.pend = np.zeros(0, np.float32)
        self.lead_done = not OPT.trim
        self.released = False
        self.first_put = True
        self.est = est_audio_s
        self.gen_samples = 0
        self.t0 = now()
        self.t_first_piece = None
        self.gated_ms = 0.0
        self.first_put_ts = None

    def _first_voiced(self, a):
        np = self.np
        n = len(a) // 240
        if n == 0:
            return None
        r = np.sqrt((a[: n * 240].reshape(n, 240) ** 2).mean(1))
        idx = np.where(r > ABS_SIL)[0]
        return int(idx[0]) * 240 if len(idx) else None

    def _last_voiced_end(self, a):
        np = self.np
        n = len(a) // 240
        if n == 0:
            return 0
        r = np.sqrt((a[: n * 240].reshape(n, 240) ** 2).mean(1))
        idx = np.where(r > ABS_SIL)[0]
        return (int(idx[-1]) + 1) * 240 if len(idx) else 0

    def _gate_ok(self, final):
        if final or not OPT.gate:
            return True
        np = self.np
        buffered = len(self.pend) / SR
        if self.t_first_piece is None or self.gen_samples == 0:
            return False
        elapsed = now() - self.t0
        running = elapsed / (self.gen_samples / SR)
        rtf = max(OPT.ema if OPT.ema is not None else 0.4, running)
        if rtf <= 1.0:
            return True
        est_total = max(self.est, self.gen_samples / SR)
        remaining = max(0.0, est_total - self.gen_samples / SR)
        return buffered >= remaining * (rtf - 1.0)

    def feed(self, a, final=False):
        """Returns False if the utterance was stopped."""
        np = self.np
        if a is not None and len(a):
            self.gen_samples += len(a)
            if self.t_first_piece is None:
                self.t_first_piece = now()
            self.pend = np.concatenate([self.pend, a])
        if not self.lead_done:
            fv = self._first_voiced(self.pend)
            if fv is None:
                if not final:
                    return True
            else:
                cut = max(0, fv - int(OPT.keep_lead_ms / 1000 * SR))
                self.pend = self.pend[cut:]
                self.lead_done = True
        if not self.lead_done and not final:
            return True
        if final and OPT.trim:
            e = self._last_voiced_end(self.pend)
            if e:
                self.pend = self.pend[: min(len(self.pend), e + int(OPT.keep_tail_ms / 1000 * SR))]
        if not self.released and not self._gate_ok(final):
            return True
        if final:
            out, self.pend = self.pend, self.pend[:0]
        else:
            hold = int(OPT.hold_ms / 1000 * SR) if OPT.trim else 0
            if len(self.pend) <= hold:
                return True
            out, self.pend = self.pend[: len(self.pend) - hold], self.pend[len(self.pend) - hold:]
        if len(out) == 0:
            return True
        out = out.copy()
        f = int(OPT.fade_ms / 1000 * SR)
        if f and not self.released:
            m = min(f, len(out))
            out[:m] *= np.linspace(0, 1, m, dtype=np.float32)
        if f and final:
            m = min(f, len(out))
            out[-m:] *= np.linspace(1, 0, m, dtype=np.float32)
        pause_s = PAUSE_S
        if OPT.pauses and self.join:
            pause_s = OPT.pauses.get(self.join, PAUSE_S * 1000) / 1000.0
        elif OPT.pauses:
            pause_s = OPT.pauses.get("sentence", PAUSE_S * 1000) / 1000.0
        ok = put_audio(self.u, self.seq, out, not self.released, pause_s)
        if not self.released:
            self.first_put_ts = now()
        self.released = True
        return ok


def synth(model, ref_audio, ref_text, interval, u, seq, text, t_enq, meta=None):
    import numpy as np
    t0 = now()
    queued_ms = (t0 - t_enq) * 1000
    try:
        if not OPT.virtual:
            PLAYER.ensure_stream()
    except Exception as e:
        emit_error("audio_device", f"cannot open default output device: {e!r}", u.id, fatal=False)
        kill_utterance(u, "stopped")
        return
    t0 = now()
    iv = interval
    first_of_utt = (u.n_gen == 0 and not u.gen_info)
    if seq == 0 and OPT.interval0 is not None:
        iv = OPT.interval0
    elif seq != 0 and OPT.interval_rest is not None:
        iv = OPT.interval_rest
    kw = {}
    if OPT.temperature is not None:
        kw["temperature"] = OPT.temperature
    if OPT.seed is not None:
        import mlx.core as mx
        mx.random.seed(OPT.seed)
    spc = OPT.spc if OPT.spc else OPT.spc_init
    out = ChunkOut(u, seq, (meta or {}).get("join"), len(text) * spc)
    ttfa = None
    total = 0
    gen = None
    ok = True
    try:
        gen = model.generate(text, ref_audio=ref_audio, ref_text=ref_text, stream=bool(iv), streaming_interval=(iv or 2.0), **kw)
        for r in gen:
            if u.dead:
                break
            a = np.array(r.audio, dtype=np.float32).reshape(-1)
            if a.size == 0:
                continue
            total += a.size
            ok = out.feed(a, final=False)
            if ttfa is None and out.released:
                ttfa = (now() - t0) * 1000
            if not ok:
                break
        if ok and not u.dead:
            ok = out.feed(None, final=True)
            if ttfa is None and out.released:
                ttfa = (now() - t0) * 1000
    except Exception as e:
        emit_error("generation_failed", f"{type(e).__name__}: {e}", u.id, fatal=False)
    finally:
        close = getattr(gen, "close", None)
        if close:
            try:
                close()
            except Exception as e:
                log("gen_close_failed", error=repr(e))
    if u.dead:
        return
    gen_ms = (now() - t0) * 1000
    if total == 0:
        emit_error("empty_audio", f"no audio generated for seq {seq}", u.id, fatal=False)
    audio_ms = total / SR * 1000
    if total:
        rtf_now = gen_ms / audio_ms
        OPT.ema = rtf_now if OPT.ema is None else 0.5 * OPT.ema + 0.5 * rtf_now
        sp = audio_ms / 1000 / max(1, len(text))
        OPT.spc = sp if OPT.spc is None else 0.5 * OPT.spc + 0.5 * sp
    with L:
        u.n_gen += 1
        gi = {"text": text, "chars": len(text), "recv_ts": (meta or {}).get("recv_ts"), "text_ts": (meta or {}).get("text_ts"),
              "queued_ms": round(queued_ms, 1), "ttfa_ms": round(ttfa or 0.0, 1), "gen_ms": round(gen_ms, 1),
              "audio_ms": round(audio_ms, 1), "rtf": round(gen_ms / audio_ms, 3) if audio_ms else None, "interval": iv, "join": (meta or {}).get("join")}
        if not u.dead:
            u.gen_info[seq] = gi
            if OPT.virtual:
                vmark(u, seq)
            else:
                PLAYER.q.append(Item("mark", u, seq, data="sentence"))
    emit("sentence", utterance=u.id, seq=seq, chars=len(text), recv_ts=gi["recv_ts"], text_ts=gi["text_ts"],
         ttfa_ms=gi["ttfa_ms"], gen_ms=gi["gen_ms"], audio_ms=gi["audio_ms"], rtf=gi["rtf"], queued_ms=gi["queued_ms"],
         _log={"text": text[:80]}, text=text)


def generation_loop(model, ref_audio, ref_text, interval):
    import mlx.core as mx
    was_busy = False
    while True:
        with CV:
            while True:
                job = pick_job()
                if job:
                    break
                if finalize_ready():
                    continue
                if was_busy:
                    break
                CV.wait()
            if job is None:
                job_idle = True
            else:
                job_idle = False
        if job_idle:
            try:
                mx.clear_cache()  # return the MLX scratch memory while nothing is being said
            except Exception as e:
                log("clear_cache_failed", error=repr(e))
            was_busy = False
            continue
        was_busy = True
        if job[0] == "synth":
            try:
                run_synth_job(model, ref_audio, ref_text, interval, job[1])
            except Exception as e:
                emit("error", code="synth_failed", message=f"{type(e).__name__}: {e}", id=job[1].id, fatal=False)
        else:
            synth(model, ref_audio, ref_text, interval, *job[1:])


# ---------------------------------------------------------------------------------------------
def main():
    global PLAYER
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--ref-audio", required=True)
    ap.add_argument("--ref-text-file", required=True)
    ap.add_argument("--streaming-interval", type=float, default=1.0)
    ap.add_argument("--tee-dir", default=None)
    ap.add_argument("--interval0", type=float, default=None, help="streaming interval for seq 0 (0 = non-streaming)")
    ap.add_argument("--interval-rest", type=float, default=None, help="streaming interval for seq>0 (0 = non-streaming)")
    ap.add_argument("--trim", action="store_true")
    ap.add_argument("--pauses", default=None, help="e.g. clause=75,sentence=300,paragraph=500,item=450")
    ap.add_argument("--fade-ms", type=float, default=0.0)
    ap.add_argument("--seed", type=int, default=None)
    ap.add_argument("--temperature", type=float, default=None)
    ap.add_argument("--gate", action="store_true")
    ap.add_argument("--hold-ms", type=float, default=350.0)
    ap.add_argument("--virtual", action="store_true", help="no audio device: analytic playhead clock (bench speed-up)")
    args = ap.parse_args()
    OPT.interval0, OPT.interval_rest, OPT.trim, OPT.fade_ms = args.interval0, args.interval_rest, args.trim, args.fade_ms
    OPT.seed, OPT.temperature, OPT.gate, OPT.hold_ms = args.seed, args.temperature, args.gate, args.hold_ms
    OPT.virtual = args.virtual
    OPT.pauses = {k: float(v) for k, v in (kv.split("=") for kv in args.pauses.split(","))} if args.pauses else None

    PLAYER = Player(tee_enabled=bool(args.tee_dir))
    if args.tee_dir:
        os.makedirs(args.tee_dir, exist_ok=True)
    threading.Thread(target=reader_loop, name="reader", daemon=True).start()
    threading.Thread(target=events_loop, args=(args.tee_dir,), name="events", daemon=True).start()
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, lambda *_: hard_exit(0))
    emit("loading")

    if not os.path.isfile(args.ref_audio):
        emit_error("ref_audio_missing", f"reference audio not found: {args.ref_audio}", fatal=True)
    if not os.path.isfile(args.ref_text_file):
        emit_error("ref_text_missing", f"reference text not found: {args.ref_text_file}", fatal=True)
    ref_text = open(args.ref_text_file, encoding="utf-8").read().strip()
    if not ref_text:
        emit_error("ref_text_empty", f"reference text is empty: {args.ref_text_file}", fatal=True)

    t0 = now()
    try:
        from mlx_audio.tts.utils import load
        from mlx_audio.utils import load_audio
        import mlx.core as mx
        model = load(args.model)
        mx.eval(model.parameters())
        ref_audio = load_audio(args.ref_audio, sample_rate=SR)
        mx.eval(ref_audio)
    except BaseException as e:
        emit_error("model_load_failed", f"{type(e).__name__}: {e}", fatal=True)
    load_ms = (now() - t0) * 1000

    t1 = now()
    try:
        n = 0
        for r in model.generate("Okay, let me take a look at that for you.", ref_audio=ref_audio, ref_text=ref_text,
                                stream=True, streaming_interval=args.streaming_interval):
            sr = getattr(r, "sample_rate", SR)
            if sr != SR:
                emit_error("sample_rate_mismatch", f"model produced {sr} Hz, expected {SR}", fatal=True)
            n += len(r.audio)
        if n == 0:
            emit_error("warmup_failed", "warm-up generation produced no audio", fatal=True)
    except Exception as e:
        emit_error("warmup_failed", f"{type(e).__name__}: {e}", fatal=True)
    warmup_ms = (now() - t1) * 1000
    emit("ready", load_ms=round(load_ms, 1), warmup_ms=round(warmup_ms, 1), rss_mb=rss_mb())

    try:
        generation_loop(model, ref_audio, ref_text, args.streaming_interval)
    except BaseException as e:
        emit_error("generation_loop_crashed", f"{type(e).__name__}: {e}", fatal=True)


if __name__ == "__main__":
    main()
