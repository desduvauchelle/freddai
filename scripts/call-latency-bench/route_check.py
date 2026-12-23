#!/usr/bin/env python3
"""Headphone route validation for a prototype "waiting cue" player.

SAFETY CONTRACT (read before changing anything):
  * Only digital silence is ever written to an audio device. Every buffer is
    asserted `max(abs(samples)) == 0` immediately before it is handed to the
    device; any violation aborts the stream. Cues exist only as bookkeeping.
  * Output streams only. No input stream is ever opened.
  * No route/volume/mute/default-device change, no Bluetooth connect/disconnect.
  * A stream is opened only on the device that is ALREADY the current default
    output, and only if that device is headphones (Bluetooth headphones that are
    connected, or a wired headphone port). Otherwise the physical test is
    reported unavailable.
  * Never runs while a Freddai call is live (call-debug events.jsonl touched in
    the last 5 minutes). Re-checked right before every stream open.

Run with the speech helper's interpreter (it has sounddevice/PortAudio):
  "$HOME/Library/Application Support/com.freddai.desktop/voice/tts/venv/bin/python" \
      scripts/call-latency-bench/route_check.py [--wait] [--simulated-only]
Outputs: /tmp/call-latency-bench/route/result.json (+ stdout report).
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import random
import re
import subprocess
import sys
import threading
import time
from collections import Counter

OUT_DIR = "/tmp/call-latency-bench/route"
CALL_DEBUG = os.path.expanduser("~/Library/Application Support/com.freddai.desktop/call-debug")
LIVE_WINDOW_S = 300
SR = 24000
CUE_S = 0.200
FADE_S = 0.060
LATENCY_REQ = 0.1
HOLD_S = 25.0

ZERO_ASSERTS = 0  # number of buffers asserted all-zero (and handed to a device)


# ----------------------------------------------------------------- helpers
def pct(vals, p):
    if not vals:
        return None
    s = sorted(vals)
    k = (len(s) - 1) * p / 100.0
    lo, hi = int(k), min(int(k) + 1, len(s) - 1)
    return s[lo] + (s[hi] - s[lo]) * (k - lo)


def stats_ms(vals_s):
    if not vals_s:
        return {"n": 0}
    ms = [v * 1000.0 for v in vals_s]
    return {"n": len(ms), "median": round(pct(ms, 50), 1), "p90": round(pct(ms, 90), 1),
            "max": round(max(ms), 1), "min": round(min(ms), 1)}


def norm(s):
    return re.sub(r"[^a-z0-9]", "", s.lower())


def run(cmd):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=60).stdout


# ------------------------------------------------------------ call-live gate
def live_call_files():
    now = time.time()
    out = []
    for p in glob.glob(os.path.join(CALL_DEBUG, "*", "events.jsonl")):
        age = now - os.path.getmtime(p)
        if age < LIVE_WINDOW_S:
            out.append((os.path.basename(os.path.dirname(p)), round(age)))
    return out


def wait_for_no_call(max_wait_s=1200, every_s=120):
    t0 = time.time()
    while True:
        live = live_call_files()
        if not live:
            return True
        if time.time() - t0 >= max_wait_s:
            return False
        print(f"call live {live}; re-check in {every_s}s", flush=True)
        time.sleep(every_s)


# ------------------------------------------------------- read-only inventory
def inventory():
    """Read-only: system_profiler audio + bluetooth. Model names only."""
    audio = json.loads(run(["system_profiler", "SPAudioDataType", "-json"]))
    bt = json.loads(run(["system_profiler", "SPBluetoothDataType", "-json"]))
    devices = []
    default_out = default_in = None
    for grp in audio.get("SPAudioDataType", []):
        for d in grp.get("_items", []):
            tr = d.get("coreaudio_device_transport", "").replace("coreaudio_device_type_", "")
            e = {"name": d["_name"], "transport": tr, "srate": d.get("coreaudio_device_srate"),
                 "out": bool(d.get("coreaudio_device_output")), "in": bool(d.get("coreaudio_device_input"))}
            if d.get("coreaudio_default_audio_output_device") == "spaudio_yes":
                default_out = e
            if d.get("coreaudio_default_audio_input_device") == "spaudio_yes":
                default_in = e
            devices.append(e)
    connected, known = {}, {}
    for s in bt.get("SPBluetoothDataType", []):
        for key, flag in (("device_connected", True), ("device_not_connected", False)):
            for dd in s.get(key, []):
                for n, v in dd.items():
                    connected[n] = flag
                    known[n] = v.get("device_minorType")
    return {"devices": devices, "default_output": default_out, "default_input": default_in,
            "bluetooth_connected": connected, "bluetooth_minor_type": known}


def is_headphone_route(inv):
    d = inv["default_output"]
    if not d:
        return False, "no default output reported"
    if d["transport"] == "bluetooth":
        if not inv["bluetooth_connected"].get(d["name"]):
            return False, f"default output {d['name']!r} is Bluetooth but not connected"
        if inv["bluetooth_minor_type"].get(d["name"]) not in ("Headphones", "Headset"):
            return False, "default output is Bluetooth but not headphones"
        return True, f"Bluetooth headphones {d['name']!r} connected and default output"
    if d["transport"] == "builtin" and "headphone" in d["name"].lower():
        return True, f"wired headphone port {d['name']!r}"
    return False, f"default output {d['name']!r} ({d['transport']}) is not a headphone route"


def read_volume():
    return run(["osascript", "-e", "get volume settings"]).strip()


# ------------------------------------------------------------ cue bookkeeping
class CueEngine:
    """Virtual cues: bookkeeping only, audio is never produced."""

    def __init__(self, sr, cue_s=CUE_S, fade_s=FADE_S):
        self.sr, self.cue_frames, self.fade_frames = sr, int(cue_s * sr), int(fade_s * sr)
        self.cues = []
        self.lock = threading.Lock()

    def request_start(self, t):
        c = {"req": t, "start_dac": None, "rem": self.cue_frames, "stop_req": None, "stopped": False,
             "end_dac": None, "stop_pickup_dac": None, "buffered_before_stop": False}
        with self.lock:
            self.cues.append(c)
        return c

    def request_stop(self, c, t):
        with self.lock:
            c["stop_req"] = t

    def on_block(self, cur_t, dac_t, frames):
        with self.lock:
            for c in self.cues:
                if c["end_dac"] is not None:
                    continue
                if c["start_dac"] is None:
                    if c["req"] <= cur_t:
                        c["start_dac"] = dac_t
                    else:
                        continue
                if c["stop_req"] is not None and c["stop_req"] <= cur_t and not c["stopped"]:
                    c["stopped"] = True
                    c["stop_pickup_dac"] = dac_t
                    c["rem"] = min(c["rem"], self.fade_frames)  # 60 ms fade of what is left
                n = min(frames, c["rem"])
                c["rem"] -= n
                if c["rem"] == 0:
                    c["end_dac"] = dac_t + n / self.sr

    def start_delays(self):
        return [c["start_dac"] - c["req"] for c in self.cues if c["start_dac"] is not None]

    def tails(self):
        out = []
        for c in self.cues:
            if c["stop_req"] is not None and c["end_dac"] is not None:
                out.append(max(0.0, c["end_dac"] - c["stop_req"]))
        return out


# ------------------------------------------------------------------ simulated
def simulate(latency_s, block, sr, n=1500, seed=7):
    """SIMULATED: fake clock; callback k fires at k*block/sr, its first frame is audible latency_s later."""
    rnd = random.Random(seed)
    t_blk = block / sr
    delays, tails = [], []
    for i in range(n):
        eng = CueEngine(sr)
        k = rnd.randint(10, 50)
        c = eng.request_start(k * t_blk + rnd.uniform(0, t_blk))  # random phase within a block
        cancel = (i % 2 == 1)
        stop_at = None
        while c["end_dac"] is None:
            k += 1
            cur = k * t_blk
            eng.on_block(cur, cur + latency_s, block)
            if cancel and stop_at is None and c["start_dac"] is not None:
                stop_at = cur + rnd.uniform(0.02, 0.16)
                eng.request_stop(c, stop_at)
        if cancel:
            tails.append(max(0.0, c["end_dac"] - c["stop_req"]))
        else:
            delays.append(c["start_dac"] - c["req"])
    return stats_ms(delays), stats_ms(tails)


def simulation_table():
    rows = []
    for sr in (24000, 48000):
        for lat in (0.020, 0.100, 0.180, 0.250):
            for blk in (256, 512, 1024):
                sd_, tl = simulate(lat, blk, sr)
                rows.append({"sr": sr, "latency_ms": int(lat * 1000), "block": blk,
                             "start_median": sd_["median"], "start_p90": sd_["p90"], "start_max": sd_["max"],
                             "tail_median": tl["median"], "tail_p90": tl["p90"], "tail_max": tl["max"]})
    return rows


# ------------------------------------------------------------------- physical
class Physical:
    def __init__(self, sd, np):
        self.sd, self.np = sd, np
        self.abort = None
        self.blocks = Counter()
        self.underflows = 0
        self.cb_lat = []  # dac - cur per callback
        self.n_cb = 0
        self.first_cb = threading.Event()
        self.first_cb_t = None
        self.eng = None
        self.status_flags = Counter()

    def make_cb(self):
        sd, np = self.sd, self.np
        me = self

        def cb(outdata, frames, tinfo, status):
            global ZERO_ASSERTS
            outdata[:] = 0.0
            # SAFETY: assert digital silence before the buffer is handed to the device.
            if float(np.max(np.abs(outdata))) != 0.0:
                me.abort = "NON-ZERO BUFFER"
                raise sd.CallbackAbort
            ZERO_ASSERTS += 1
            if me.first_cb_t is None:
                me.first_cb_t = time.perf_counter()
                me.first_cb.set()
            me.n_cb += 1
            me.blocks[frames] += 1
            if status:
                me.status_flags[str(status)] += 1
                if status.output_underflow:
                    me.underflows += 1
            cur, dac = float(tinfo.currentTime), float(tinfo.outputBufferDacTime)
            me.cb_lat.append(dac - cur)
            if me.eng is not None:
                me.eng.on_block(cur, dac, frames)
        return cb

    def reinit(self):
        t = time.perf_counter()
        self.sd._terminate()
        self.sd._initialize()
        return time.perf_counter() - t

    def open_stream(self, expect_name):
        """Gate, open one output stream on the DEFAULT device, return timing parts."""
        sd = self.sd
        live = live_call_files()
        if live:
            raise RuntimeError(f"call became live before open: {live}")
        t_reinit = self.reinit()
        dev = sd.query_devices(kind="output")
        if norm(dev["name"]) != norm(expect_name):
            raise RuntimeError(f"default output changed: {dev['name']!r} != {expect_name!r}")
        self.first_cb.clear()
        self.first_cb_t = None
        t0 = time.perf_counter()
        # device=None -> PortAudio default output (never an explicit index). Output only.
        s = sd.OutputStream(samplerate=SR, channels=1, dtype="float32", callback=self.make_cb(),
                            latency=LATENCY_REQ)
        t1 = time.perf_counter()
        if norm(sd.query_devices(s.device)["name"]) != norm(expect_name):
            s.close()
            raise RuntimeError("stream device is not the expected default output")
        s.start()
        t2 = time.perf_counter()
        if not self.first_cb.wait(10):
            s.abort(); s.close()
            raise RuntimeError("no callback within 10 s")
        return s, {"reinit_ms": t_reinit * 1000, "create_ms": (t1 - t0) * 1000,
                   "start_ms": (t2 - t1) * 1000, "to_first_cb_ms": (self.first_cb_t - t0) * 1000,
                   "reinit_plus_open_to_first_cb_ms": t_reinit * 1000 + (self.first_cb_t - t0) * 1000}


def physical_test(expect_name, seed=11):
    import numpy as np
    import sounddevice as sd
    rnd = random.Random(seed)
    P = Physical(sd, np)
    res = {"open_cycles": []}
    # (a) open cost x5, 3 s closed in between
    for i in range(5):
        s, parts = P.open_stream(expect_name)
        time.sleep(0.5)
        s.stop(); s.close()
        res["open_cycles"].append({k: round(v, 1) for k, v in parts.items()})
        if P.abort:
            raise RuntimeError(P.abort)
        time.sleep(3.0)
    # main stream
    P.eng = CueEngine(SR)
    P.cb_lat.clear(); P.blocks.clear(); P.underflows = 0
    s, parts = P.open_stream(expect_name)
    res["main_open"] = {k: round(v, 1) for k, v in parts.items()}
    res["stream_latency_reported_s"] = float(s.latency)
    res["samplerate"] = float(s.samplerate)
    res["device"] = sd.query_devices(s.device)["name"]
    t_begin = time.perf_counter()
    time.sleep(1.0)
    # (c) 12 schedule cues
    c_cues = []
    for _ in range(12):
        time.sleep(rnd.uniform(0.35, 0.75))
        c_cues.append(P.eng.request_start(s.time))
    time.sleep(0.8)
    # (d) 12 cancel cues
    d_cues = []
    for _ in range(12):
        c = P.eng.request_start(s.time)
        t_w = time.perf_counter()
        while c["start_dac"] is None and time.perf_counter() - t_w < 3:
            time.sleep(0.001)
        time.sleep(rnd.uniform(0.02, 0.16))  # random point mid-cue (cue is 200 ms)
        P.eng.request_stop(c, s.time)
        t_w = time.perf_counter()
        while c["end_dac"] is None and time.perf_counter() - t_w < 3:
            time.sleep(0.001)
        d_cues.append(c)
        time.sleep(rnd.uniform(0.3, 0.5))
        if P.abort:
            break
    while time.perf_counter() - t_begin < HOLD_S:
        time.sleep(0.05)
    s.stop(); s.close()
    if P.abort:
        raise RuntimeError(P.abort)
    lat = P.cb_lat
    res["dac_minus_callback_ms"] = stats_ms(lat)
    res["c_start_delay_ms"] = stats_ms([c["start_dac"] - c["req"] for c in c_cues if c["start_dac"] is not None])
    res["d_tail_ms"] = stats_ms([max(0.0, c["end_dac"] - c["stop_req"]) for c in d_cues
                                 if c["end_dac"] is not None and c["stop_req"] is not None])
    res["d_cues_fully_buffered_before_stop"] = sum(1 for c in d_cues if not c["stopped"])
    res["underflows"] = P.underflows
    res["status_flags"] = dict(P.status_flags)
    res["block_sizes"] = dict(P.blocks)
    res["callbacks"] = P.n_cb
    return res


# ----------------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--wait", action="store_true", help="if a call is live, wait (120 s re-check, max 20 min)")
    ap.add_argument("--simulated-only", action="store_true")
    a = ap.parse_args()
    os.makedirs(OUT_DIR, exist_ok=True)
    out = {"ts": time.strftime("%F %T")}

    inv = inventory()
    out["inventory"] = inv
    ok, why = is_headphone_route(inv)
    out["headphones_default_output"] = ok
    out["headphones_reason"] = why
    out["volume_before"] = read_volume()
    out["default_before"] = inv["default_output"]["name"] if inv["default_output"] else None
    out["speech_helper_procs"] = [l[:160] for l in run(["pgrep", "-fl", "voice/tts|voice-tts|tts/server"]).splitlines()]
    print("headphones default output:", ok, "-", why, flush=True)

    out["physical"] = {"ran": False}
    if a.simulated_only:
        out["physical"]["reason"] = "--simulated-only"
    elif not ok:
        out["physical"]["reason"] = f"unavailable: {why}"
    else:
        free = wait_for_no_call() if a.wait else not live_call_files()
        if not free:
            out["physical"]["reason"] = f"call live: {live_call_files()}"
        else:
            try:
                out["physical"] = {"ran": True, **physical_test(inv["default_output"]["name"])}
            except Exception as e:  # loud, not silent
                out["physical"] = {"ran": False, "reason": f"FAILED: {e!r}"}
                print("PHYSICAL TEST FAILED:", repr(e), file=sys.stderr, flush=True)
    out["zero_buffer_asserts"] = ZERO_ASSERTS

    out["SIMULATED"] = simulation_table()

    after = inventory()
    out["default_after"] = after["default_output"]["name"] if after["default_output"] else None
    out["volume_after"] = read_volume()
    out["default_unchanged"] = out["default_before"] == out["default_after"]
    out["volume_unchanged"] = out["volume_before"] == out["volume_after"]
    json.dump(out, open(os.path.join(OUT_DIR, "result.json"), "w"), indent=2)
    print(json.dumps({k: v for k, v in out.items() if k not in ("inventory",)}, indent=1))


if __name__ == "__main__":
    main()
