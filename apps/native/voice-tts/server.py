#!/usr/bin/env python3
"""Freddai local TTS sidecar: a warm Qwen3-TTS (mlx-audio) process driven by newline-delimited JSON.

stdin  : commands  {"op":"speak"|"finish"|"synth"|"stop"|"shutdown", ...}
stdout : events    {"ev":"loading"|"ready"|"start"|"sentence"|"played"|"underrun"|"behind"|"end"|"synth_done"|"synth_cancelled"|"error", ...}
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
IDLE_CLOSE_S = 1.5      # close the audio device after this long with nothing to play

# Playback-smoothness tuning (measured on an M5 Pro; see README.md "Smoothness").
JOINS = ("clause", "sentence", "paragraph", "item")
DEFAULT_PAUSES_MS = {"clause": 75.0, "sentence": 300.0, "item": 450.0, "paragraph": 500.0}
PAUSES_MS = dict(DEFAULT_PAUSES_MS)   # pause inserted BEFORE a chunk, by the kind of join with the previous chunk (--pauses)
ABS_SIL = 0.003         # a 10 ms frame with rms below this counts as silence (about -50 dBFS)
LEAD_KEEP_S = 0.015     # leading silence kept after trimming
TAIL_KEEP_S = 0.040     # trailing silence kept after trimming
FADE_S = 0.008          # fade-in / fade-out at chunk edges
HOLD_S = 0.150          # soft hold-back of the newest audio so the true tail can still be trimmed
RESUME_S = 0.400        # after a mid-chunk underrun, wait for this much buffered audio (or generation finished) before resuming
INTERVAL0_S = 0.5       # streaming interval for the first chunk of an utterance
INTERVAL_REST_S = 1.0   # ... for later chunks
RTF_ALPHA = 0.5         # EWMA weight of the newest chunk
SPC_INIT = 0.062        # seconds of audio per character before anything was measured
BEHIND_REPORT_MS = 250.0
GATE_SAFETY = 1.5       # the gate plans for generation this much slower than measured: load spikes during a chunk must not starve playback
GATE_RECENT_N = 3       # ... and uses the worst RTF of this many recent chunks rather than their average

_emit_lock = threading.Lock()
_log_lock = threading.Lock()
T_START = time.monotonic()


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
        self.gen_active = False    # a chunk is being generated: keep the device open
        self._open_lock = threading.Lock()   # serialises PortAudio re-init + stream open
        self._last_device = None   # describe_output_device() of the previous stream

    # -- helpers (call with L held) --
    def busy(self):
        return bool(self.q) or self.cur is not None

    def queued_samples(self):
        """Samples (speech and pause) still to be played ahead of anything queued next."""
        n = (len(self.cur.data) - self.pos) if self.cur is not None else 0
        for it in self.q:
            if it.kind == "pcm":
                n += len(it.data)
        return n

    def audio_ahead(self):
        """True if non-silent audio is still waiting to be played."""
        if self.cur is not None and not self.cur.silence and self.pos < len(self.cur.data):
            return True
        return any(it.kind == "pcm" and not it.silence for it in self.q)

    def resume_blocked(self):
        """Starved mid-chunk: do not dribble. Resume only with RESUME_S buffered, or once the chunk's generation finished
        (its `sentence` mark is queued)."""
        tot = 0
        for it in self.q:
            if it.kind == "mark":
                return False
            tot += len(it.data)
            if tot >= RESUME_S * SR:
                return False
        return True

    # -- stream lifecycle (called WITHOUT L held; opening can be slow) --
    def ensure_stream(self):
        import sounddevice as sd
        from audio_device import describe_output_device, device_changed
        with self._open_lock:
            with L:
                if self.stream is not None:
                    self.idle_since = now()
                    return
            # No stream is open: PortAudio only reads the system default output at initialisation, so re-initialise it
            # now, otherwise a default-device change since the last stream (headphones connected) is never seen.
            reinit_error = None
            try:
                sd._terminate()
                sd._initialize()
            except Exception as e:
                reinit_error = repr(e)
                log("audio_reinit_failed", error=reinit_error)
            dev = None
            try:
                dev = describe_output_device(sd.query_devices(kind="output"))
            except Exception as e:
                log("audio_device_query_failed", error=repr(e))
            try:
                s = sd.OutputStream(samplerate=SR, channels=1, dtype="float32", callback=self._cb, latency=0.1,
                                    device=dev["device_index"] if dev else None)
                s.start()
            except Exception as e:
                log("audio_open_failed", error=repr(e), device=dev["device"] if dev else None,
                    device_index=dev["device_index"] if dev else None, reinit_error=reinit_error)
                raise
            changed = device_changed(self._last_device, dev) if dev else False
            if dev:
                self._last_device = dev
            with L:
                if self.stream is None:
                    self.stream = s
                    self.idle_since = now()
                    s = None
            if s is not None:  # lost a race with another opener
                s.close()
            log("audio_open", samplerate=SR, changed=changed, reinit_error=reinit_error, **(dev or {}))

    def close_if_idle(self):
        with L:
            if self.stream is None or self.busy() or self.gen_active or now() - self.idle_since < IDLE_CLOSE_S:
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
                    if self.starved_since is not None and self.resume_blocked():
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


def stop_utterance(uid):
    with L:
        u = UTTS.get(uid)
        if u is None or u.dead or u.ended:
            return
        u.dead = True
        u.pending.clear()
        PLAYER.q = deque(item for item in PLAYER.q if item.utt is not u)
        if PLAYER.cur_utt is u:
            PLAYER.cur = PLAYER.cur_utt = PLAYER.cur_sentence = None
            PLAYER.starved_since = None
        for key in list(PLAYER.rec):
            if key[0] is u:
                del PLAYER.rec[key]
        CV.notify_all()
    EVENTS.put(("end", u, "stopped"))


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
        join = cmd.get("join")
        if join is None:
            join = "sentence"
        elif join not in JOINS:
            return emit_error("bad_command", f"speak join must be one of {', '.join(JOINS)}", uid)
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
            u.pending.append((seq, text.strip(), now(), {"recv_ts": round(time.time() * 1000.0, 1), "text_ts": text_ts, "join": join}))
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
        if "utterance" not in cmd:
            do_stop()
        elif isinstance(cmd["utterance"], str):
            stop_utterance(cmd["utterance"])
        else:
            emit_error("bad_command", "stop needs a string utterance", None)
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


def frame_rms(a):
    import numpy as np
    n = len(a) // 240
    if n == 0:
        return None
    return np.sqrt((a[: n * 240].reshape(n, 240) ** 2).mean(1))


def first_voiced(a):
    """Sample index of the first 10 ms frame that is not silence, or None."""
    import numpy as np
    r = frame_rms(a)
    if r is None:
        return None
    idx = np.where(r > ABS_SIL)[0]
    return int(idx[0]) * 240 if len(idx) else None


def last_voiced_end(a):
    """Sample index just after the last non-silent 10 ms frame (0 if none)."""
    import numpy as np
    r = frame_rms(a)
    if r is None:
        return 0
    idx = np.where(r > ABS_SIL)[0]
    return (int(idx[-1]) + 1) * 240 if len(idx) else 0


def fade_edges(a, fade_in, fade_out):
    import numpy as np
    a = a.copy()
    m = min(int(FADE_S * SR), len(a))
    if m > 0 and fade_in:
        a[:m] *= np.linspace(0, 1, m, dtype=np.float32)
    if m > 0 and fade_out:
        a[-m:] *= np.linspace(1, 0, m, dtype=np.float32)
    return a


def trim_whole(a):
    """Trim a complete clip (synth path): lead to LEAD_KEEP_S, tail to TAIL_KEEP_S, fade both edges. -> (audio, lead_ms, tail_ms)."""
    fv = first_voiced(a)
    if fv is None:
        return a, 0.0, 0.0   # all silence: leave it alone
    cut = max(0, fv - int(LEAD_KEEP_S * SR))
    end = min(len(a), last_voiced_end(a) + int(TAIL_KEEP_S * SR))
    out = fade_edges(a[cut:end], True, True)
    return out, cut / SR * 1000.0, (len(a) - end) / SR * 1000.0


def put_audio(u, seq, data, first_chunk, pause_s=0.0, finish=None):
    """Queue PCM (and, with `finish`, the chunk's generation info + end-of-chunk mark in the same critical section, so the device
    can never see audio without its mark). `pause_s` is the join pause target before the chunk; silence already played since the
    previous chunk (device starved) counts towards it. Returns False if the utterance was stopped."""
    with L:
        if u.dead:
            return False
        if data is not None and len(data):
            if first_chunk and u.n_gen > 0 and PLAYER.had_prev and pause_s > 0:
                already = 0.0 if PLAYER.audio_ahead() else PLAYER.sil / SR + PLAYER.queued_samples() / SR
                pad = int(max(0.0, pause_s - already) * SR)
                if pad > 0:
                    import numpy as np
                    PLAYER.q.append(Item("pcm", u, data=np.zeros(pad, np.float32), silence=True))
            PLAYER.q.append(Item("pcm", u, seq, data))
        if finish is not None:
            u.n_gen += 1
            u.gen_info[seq] = finish
            PLAYER.q.append(Item("mark", u, seq, data="sentence"))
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
            raw = np.concatenate(chunks)
            audio, trim_lead_ms, trim_tail_ms = trim_whole(raw)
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
    raw_ms = raw.size / SR * 1000
    emit("synth_done", id=req.id, path=req.path, audio_ms=round(audio_ms, 1), gen_ms=round(gen_ms, 1),
         rtf=round(gen_ms / raw_ms, 3) if raw_ms else None, trim_lead_ms=round(trim_lead_ms, 1), trim_tail_ms=round(trim_tail_ms, 1))


RTF_EWMA = None       # EWMA of generation RTF over recent chunks (generation thread only)
SPC_EWMA = SPC_INIT   # EWMA of seconds of audio per character
RTF_RECENT = deque(maxlen=GATE_RECENT_N)   # RTF of the last few chunks (the gate plans on the worst of them, not the average)


class ChunkOut:
    """Output stage for one chunk, fed with the model's streamed pieces on the generation thread:
    leading-silence trim, soft tail hold-back, edge fades, join pause (via put_audio) and the stay-ahead gate."""

    def __init__(self, u, seq, join, text_len, interval, gi):
        import numpy as np
        self.np = np
        self.u, self.seq, self.join, self.text_len, self.interval, self.gi = u, seq, join, text_len, interval, gi
        self.t0 = now()
        self.pend = np.zeros(0, np.float32)
        self.lead_done = False
        self.released = False
        self.gen_samples = 0
        self.first_samples = 0
        self.t_first = None
        # snapshot of what earlier chunks / utterances measured: the worse of the EWMA and the worst recent chunk (None before any)
        self.rtf_prev = max([x for x in [RTF_EWMA, *RTF_RECENT] if x is not None], default=None)
        self.ready_t = None             # first time the gate was consulted with audio waiting
        self.ready_q_ms = 0.0
        self.gated = False
        self.last_rtf = None
        self.trim_lead_ms = 0.0
        self.trim_tail_ms = 0.0
        self.pause_ms = PAUSES_MS[join] if seq > 0 and u.n_gen > 0 else 0.0

    def _queued_s(self):
        with L:
            return PLAYER.queued_samples() / SR

    def _running_rtf(self):
        """Steady-state generation speed of this chunk (excludes the first piece, which carries the prefill)."""
        after = (self.gen_samples - self.first_samples) / SR
        if self.t_first is None or after < 0.5:
            return None
        return (now() - self.t_first) / after

    def _gate_open(self):
        if self.seq == 0:
            rtf = self.rtf_prev
            if rtf is None or rtf * GATE_SAFETY <= 1.0:
                return True
        else:
            cands = [x for x in (self.rtf_prev, self._running_rtf()) if x is not None]
            if not cands:
                return True
            rtf = max(cands)
            if rtf * GATE_SAFETY <= 1.0:
                return True
        self.last_rtf = rtf
        rtf = rtf * GATE_SAFETY      # plan on a slower generator than measured
        gen_s = self.gen_samples / SR
        remaining = max(0.0, max(self.text_len * SPC_EWMA, gen_s) - gen_s)
        q = self._queued_s()
        # when this chunk starts playing, `q` seconds of earlier audio have played and q / rtf more audio was generated
        buffered = len(self.pend) / SR + q / rtf
        remaining_at_start = max(0.0, remaining - q / rtf)
        return buffered >= remaining_at_start * (rtf - 1.0)

    def _margin_s(self):
        """Cushion the playhead needs so the next streamed piece arrives before it runs dry."""
        run = self._running_rtf()
        rtf = max(self.rtf_prev if self.rtf_prev is not None else 0.3, run if run is not None else 0.0, 0.25)
        return min(1.5, max(0.25, 1.3 * self.interval * rtf))

    def feed(self, a, final=False):
        """Returns False if the utterance was stopped."""
        np = self.np
        if a is not None and len(a):
            if self.t_first is None:
                self.t_first = now()
                self.first_samples = len(a)
            self.gen_samples += len(a)
            self.pend = np.concatenate([self.pend, a])
        if not self.lead_done:
            fv = first_voiced(self.pend)
            if fv is None:
                if not final:
                    return True
                self.trim_lead_ms = len(self.pend) / SR * 1000.0   # nothing but silence
                self.pend = self.pend[:0]
            else:
                cut = max(0, fv - int(LEAD_KEEP_S * SR))
                self.pend = self.pend[cut:]
                self.trim_lead_ms = cut / SR * 1000.0
            self.lead_done = True
        if final and len(self.pend):
            before = len(self.pend)
            keep = min(before, last_voiced_end(self.pend) + int(TAIL_KEEP_S * SR))
            self.pend = self.pend[:keep]
            self.trim_tail_ms += (before - keep) / SR * 1000.0
        if not self.released and not final and len(self.pend):
            # start-up cushion: do not start playing on less audio than the next streamed piece needs to arrive (a mostly silent
            # first piece trims down to a few ms); this only ever waits for one more piece
            if len(self.pend) / SR + self._queued_s() < self._margin_s():
                return True
            if self.ready_t is None:
                self.ready_t = now()
                self.ready_q_ms = self._queued_s() * 1000.0
            if not self._gate_open():
                self.gated = True
                return True
        if final:
            out, self.pend = self.pend, self.pend[:0]
        else:
            if not len(self.pend):
                return True
            hold = int(HOLD_S * SR)
            out_len = len(self.pend) - hold
            # Soft hold-back: the newest HOLD_S stays pending (so the true tail can be trimmed) only while enough audio is already
            # buffered ahead of the playhead; otherwise it is released, it cannot be the tail of a chunk still streaming.
            if self._queued_s() + max(out_len, 0) / SR >= self._margin_s():
                if out_len <= 0:
                    return True
                out, self.pend = self.pend[:out_len], self.pend[out_len:]
            else:
                out, self.pend = self.pend, self.pend[:0]
        if len(out):
            out = fade_edges(out, not self.released, final)
        first_release = not self.released and len(out) > 0
        if first_release:
            self.gi["ttfa_ms"] = round((now() - self.t0) * 1000.0, 1)
        if final:
            self.gi["trim_lead_ms"] = round(self.trim_lead_ms, 1)
            self.gi["trim_tail_ms"] = round(self.trim_tail_ms, 1)
        pause_s = self.pause_ms / 1000.0
        if len(out) or final:
            ok = put_audio(self.u, self.seq, out, not self.released, pause_s, finish=self.gi if final else None)
        else:
            ok = True
        if first_release:
            self.released = True
            if self.gated and self.ready_t is not None:
                audible = (now() - self.ready_t) * 1000.0 - self.ready_q_ms - self.pause_ms
                if audible > BEHIND_REPORT_MS:
                    emit("behind", utterance=self.u.id, seq=self.seq, rtf=round(self.last_rtf or 0.0, 2), delay_ms=round(audible, 1))
        return ok


def synth(model, ref_audio, ref_text, interval, u, seq, text, t_enq, meta=None):
    """Generate one chunk. The device stays open while a chunk is being generated (the gate can hold audio back for seconds)."""
    with L:
        PLAYER.gen_active = True
    try:
        _synth(model, ref_audio, ref_text, interval, u, seq, text, t_enq, meta)
    finally:
        with L:
            PLAYER.gen_active = False
            PLAYER.idle_since = now()


def _synth(model, ref_audio, ref_text, interval, u, seq, text, t_enq, meta=None):
    global RTF_EWMA, SPC_EWMA
    import numpy as np
    meta = meta or {}
    t0 = now()
    queued_ms = (t0 - t_enq) * 1000
    try:
        PLAYER.ensure_stream()
    except Exception as e:
        emit_error("audio_device", f"cannot open default output device: {e!r} (last device: {PLAYER._last_device})", u.id, fatal=False)
        kill_utterance(u, "stopped")
        return
    first_of_utt = seq == 0 or u.n_gen == 0
    iv = INTERVAL0_S if first_of_utt else INTERVAL_REST_S
    join = meta.get("join") or "sentence"
    gi = {"text": text, "chars": len(text), "recv_ts": meta.get("recv_ts"), "text_ts": meta.get("text_ts"), "join": join if not first_of_utt else None,
          "queued_ms": round(queued_ms, 1), "ttfa_ms": 0.0, "interval": iv}
    out = ChunkOut(u, seq, join, len(text), iv, gi)
    total = 0
    gen = None
    ok = True
    tm = {"next_wall": 0.0, "next_cpu": 0.0, "feed_wall": 0.0, "pieces": []}
    try:
        gen = model.generate(text, ref_audio=ref_audio, ref_text=ref_text, stream=True, streaming_interval=iv)
        gen_it = iter(gen)
        while True:
            # timing: wall + this thread's CPU time spent inside the model's generator (CPU << wall means starved or waiting on the GPU)
            w0, c0 = time.monotonic(), time.thread_time()
            try:
                r = next(gen_it)
            except StopIteration:
                tm["next_wall"] += time.monotonic() - w0
                tm["next_cpu"] += time.thread_time() - c0
                break
            w1 = time.monotonic()
            tm["next_wall"] += w1 - w0
            tm["next_cpu"] += time.thread_time() - c0
            tm["pieces"].append(round((w1 - w0) * 1000))
            if u.dead:
                break
            a = np.array(r.audio, dtype=np.float32).reshape(-1)
            if a.size == 0:
                continue
            total += a.size
            ok = out.feed(a, final=False)
            tm["feed_wall"] += time.monotonic() - w1
            if not ok:
                break
    except Exception as e:
        emit_error("generation_failed", f"{type(e).__name__}: {e}", u.id, fatal=False)
    finally:
        close = getattr(gen, "close", None)
        if close:
            try:
                close()
            except Exception as e:
                log("gen_close_failed", error=repr(e))
    if u.dead or not ok:
        return
    gen_ms = (now() - t0) * 1000
    audio_ms = total / SR * 1000
    if total == 0:
        emit_error("empty_audio", f"no audio generated for seq {seq}", u.id, fatal=False)
    else:
        rtf_now = gen_ms / audio_ms
        RTF_EWMA = rtf_now if RTF_EWMA is None else RTF_ALPHA * rtf_now + (1 - RTF_ALPHA) * RTF_EWMA
        RTF_RECENT.append(rtf_now)
        sp = audio_ms / 1000 / max(1, len(text))
        SPC_EWMA = RTF_ALPHA * sp + (1 - RTF_ALPHA) * SPC_EWMA
    log("gen_timing", utterance=u.id, seq=seq, chars=len(text), gen_ms=round(gen_ms), audio_ms=round(audio_ms),
        in_generate_wall_ms=round(tm["next_wall"] * 1000), in_generate_cpu_ms=round(tm["next_cpu"] * 1000),
        in_feed_ms=round(tm["feed_wall"] * 1000), piece_wait_ms=tm["pieces"], rtf_est=None if RTF_EWMA is None else round(RTF_EWMA, 3),
        load=round(os.getloadavg()[0], 1))
    gi.update({"gen_ms": round(gen_ms, 1), "audio_ms": round(audio_ms, 1), "rtf": round(gen_ms / audio_ms, 3) if audio_ms else None})
    if not out.feed(None, final=True):    # trims the true tail, queues the last audio and the chunk mark atomically
        return
    emit("sentence", utterance=u.id, seq=seq, chars=len(text), recv_ts=gi["recv_ts"], text_ts=gi["text_ts"],
         ttfa_ms=gi["ttfa_ms"], gen_ms=gi["gen_ms"], audio_ms=gi["audio_ms"], rtf=gi["rtf"], queued_ms=gi["queued_ms"],
         trim_lead_ms=gi.get("trim_lead_ms"), trim_tail_ms=gi.get("trim_tail_ms"),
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
    global PLAYER, INTERVAL0_S, INTERVAL_REST_S, RTF_EWMA
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--ref-audio", required=True)
    ap.add_argument("--ref-text-file", required=True)
    ap.add_argument("--streaming-interval", type=float, default=1.0)
    ap.add_argument("--tee-dir", default=None)
    ap.add_argument("--interval0", type=float, default=INTERVAL0_S, help="streaming interval (s) for the first chunk of an utterance")
    ap.add_argument("--interval-rest", type=float, default=INTERVAL_REST_S, help="streaming interval (s) for later chunks")
    ap.add_argument("--pauses", default=None, help="join pauses in ms, e.g. clause=75,sentence=300,item=450,paragraph=500 (partial ok)")
    ap.add_argument("--seed-rtf", type=float, default=None, help="test hook: pretend earlier chunks measured this generation RTF")
    args = ap.parse_args()
    INTERVAL0_S, INTERVAL_REST_S, RTF_EWMA = args.interval0, args.interval_rest, args.seed_rtf
    if args.pauses:
        try:
            for kv in args.pauses.split(","):
                k, v = kv.split("=")
                if k.strip() not in JOINS:
                    raise ValueError(f"unknown join {k!r}")
                PAUSES_MS[k.strip()] = float(v)
        except ValueError as e:
            ap.error(f"--pauses: {e}")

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
