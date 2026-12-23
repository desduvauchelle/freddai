#!/usr/bin/env python3
"""Call latency baseline: end of user speech -> first audible reply audio, per turn, per stage.

READ-ONLY on the app: it copies session.json + events.jsonl (never audio, never ACTIVE) from the
call-debug folder into /tmp/call-latency-bench/sessions, then reads the Freddai logs
(~/Library/Logs/Freddai/*.log) read-only. Everything it writes stays under --out (default
/tmp/call-latency-bench) because the data derives from private calls. No transcript text is printed.

Usage:
  python3 scripts/call-latency-bench/baseline.py            # copy sessions, build rows, print stats
  python3 scripts/call-latency-bench/baseline.py --no-copy  # reuse the already-copied sessions
  python3 scripts/call-latency-bench/baseline.py --quiet    # only write json files

Outputs: <out>/baseline_turns.json, <out>/stream_timings.json, <out>/baseline_stats.json

HOW TURNS ARE JOINED (see the "join" notes in each row):
  * One row per `voice_send` (phone or desktop-ui). t0 (end of user speech) = voice_send.t_ms -
    voice_send.sinceEndOfVoiceMs (client clock). Cross-checked against phone_end_of_turn.t_ms -
    msSinceVoiced.
  * Mac events (segment_received, transcript_ready, turn_received, call_turn_phase, tts_synth) join
    by time window and, for transcript<->client segment, by char count. No shared turn id exists.
  * The reply is the first voice_chunk with chunk_seq 0 between this send and the NEXT send.
    A turn whose reply never starts before the next send has no audible audio (row.audible=false).
  * Phone and Mac clocks are both epoch ms; they are NTP-synced and measured to agree within ~0.1 s
    (see clock_check in baseline_stats.json); phone-side deltas are exact, cross-clock ones +-0.1 s.
  * Desktop sessions of Dec 15 evening onward have no `desktop-ui` events in events.jsonl; the
    voice_ui lines in native.log fill the one that is still in the rotated log. Others are skipped
    (no end-of-speech clock, no play time) and listed under skipped_sessions.
"""
import argparse, glob, json, os, re, shutil, statistics, sys
from collections import Counter, defaultdict

HOME = os.path.expanduser("~")
CALL_DEBUG = f"{HOME}/Library/Application Support/com.freddai.desktop/call-debug"
LOGDIR = f"{HOME}/Library/Logs/Freddai"


def pct(xs, p):
    xs = sorted(xs)
    if not xs:
        return None
    k = (len(xs) - 1) * p / 100.0
    f, c = int(k), min(int(k) + 1, len(xs) - 1)
    return xs[f] + (xs[c] - xs[f]) * (k - f)


def summarize(xs):
    xs = [x for x in xs if x is not None]
    if not xs:
        return {"n": 0}
    return {"n": len(xs), "median": round(pct(xs, 50)), "p75": round(pct(xs, 75)), "p90": round(pct(xs, 90)),
            "min": round(min(xs)), "max": round(max(xs))}


def load_events(path):
    ev = []
    for i, line in enumerate(open(path, errors="replace")):
        try:
            e = json.loads(line)
        except Exception:
            continue
        e["_i"] = i
        if isinstance(e.get("t_ms"), (int, float)):
            ev.append(e)
    return ev


KV = re.compile(r'(\w+)=("(?:[^"\\]|\\.)*"|\S+)')


def parse_native_log(path):
    """voice_ui lines (desktop controller events) and local_tts_chunk lines from native.log."""
    voice_ui, tts = [], []
    if not os.path.exists(path):
        return voice_ui, tts
    for line in open(path, errors="replace"):
        if line.startswith("ev=voice_ui ts="):
            m = re.match(r"ev=voice_ui ts=(\d+) (\S+) (\{.*\})\s*$", line)
            if not m:
                continue
            try:
                d = json.loads(m.group(3))
            except Exception:
                continue
            d["event"] = m.group(2)
            d["t_ms"] = int(m.group(1))
            if "chunk_seq" not in d and "seq" in d:
                d["chunk_seq"] = d.get("seq")  # native.log voice_ui lines use `seq` for the chunk index
            d["src"] = "desktop-ui"
            d["_from"] = "native.log"
            voice_ui.append(d)
        elif line.startswith("ev=local_tts_chunk"):
            kv = {k: v.strip('"') for k, v in KV.findall(line)}
            d = {"event": "local_tts_" + kv.get("phase", "?"), "src": "desktop-tts", "_from": "native.log"}
            for k, v in kv.items():
                if k in ("phase",):
                    continue
                try:
                    d[k] = float(v)
                except Exception:
                    d[k] = v
            ts = d.get("text_ts") or d.get("recv_ts")
            if ts:
                d["t_ms"] = ts
                tts.append(d)
    return voice_ui, tts


def words(text):
    return len(re.findall(r"\S+", text)) if text else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="/tmp/call-latency-bench")
    ap.add_argument("--no-copy", action="store_true")
    ap.add_argument("--quiet", action="store_true")
    a = ap.parse_args()
    sess_dir = f"{a.out}/sessions"
    os.makedirs(sess_dir, exist_ok=True)
    if not a.no_copy:
        for d in sorted(glob.glob(f"{CALL_DEBUG}/2*")):
            name = os.path.basename(d)
            os.makedirs(f"{sess_dir}/{name}", exist_ok=True)
            for fn in ("session.json", "events.jsonl"):
                if os.path.exists(f"{d}/{fn}"):
                    shutil.copyfile(f"{d}/{fn}", f"{sess_dir}/{name}/{fn}")

    native_ui, native_tts = parse_native_log(f"{LOGDIR}/native.log")
    # companion.reply.phase (dispatch command + host_call_ms) lives in native.previous.log / native.log
    reply_phase = []
    for lf in ("native.previous.log", "native.log"):
        p = f"{LOGDIR}/{lf}"
        if not os.path.exists(p):
            continue
        for line in open(p, errors="replace"):
            if line.startswith("companion.reply.phase"):
                kv = dict(KV.findall(line))
                try:
                    reply_phase.append({"t": int(kv["ts"]), "command": kv.get("command"),
                                        "host_call_ms": float(kv.get("host_call_ms", "nan")),
                                        "ok": kv.get("ok"), "thread": kv.get("thread")})
                except Exception:
                    pass

    rows, streams, skipped = [], [], []
    clock = []
    for sd in sorted(glob.glob(f"{sess_dir}/2*")):
        sid = os.path.basename(sd)
        meta = json.load(open(f"{sd}/session.json"))
        ev = load_events(f"{sd}/events.jsonl")
        transport = "phone" if meta.get("transport") == "lan" else "desktop"
        device_name = meta.get("device")
        start_ms = meta.get("started_ms", 0)
        end_ms = meta.get("ended_ms") or 10 ** 15
        ui_src = "phone" if transport == "phone" else "desktop-ui"
        if transport == "desktop" and not any(e.get("src") == "desktop-ui" for e in ev):
            extra = [e for e in native_ui if start_ms <= e["t_ms"] <= end_ms]
            if extra:
                ev += extra
        if transport == "desktop":
            ev += [e for e in native_tts if start_ms - 60000 <= e["t_ms"] <= end_ms + 60000]
        ev.sort(key=lambda e: (e["t_ms"], e["_i"] if "_i" in e else 0))
        sends = [e for e in ev if e.get("event") == "voice_send" and e.get("src") == ui_src]
        if not sends:
            skipped.append({"session": sid, "transport": transport, "reason": "no voice_send events (call too short / no desktop-ui events in events.jsonl or native.log)",
                            "mac_turns": sum(1 for e in ev if e.get("event") == "call_turn_phase" and e.get("phase") == "launch.state_locked")})
            continue
        # phone clock vs mac clock sanity: mac_done_ms (mac) -> jsReceivedAt (phone) lower bound of |offset|
        for e in ev:
            if e.get("event") == "voice_synth_rx" and e.get("macDoneMs") and e.get("jsReceivedAt"):
                clock.append(e["jsReceivedAt"] - e["macDoneMs"])

        mac_ev = [e for e in ev if e.get("src") == "mac"]
        by = defaultdict(list)
        for e in ev:
            by[e.get("event")].append(e)
        provider = meta.get("provider")
        model = meta.get("model")

        listen_state = False
        listen_toggles = sorted([e for e in by["voice_listen_only"] if e.get("src") == ui_src], key=lambda e: e["t_ms"])

        def listen_on_at(t):
            st = False
            for e in listen_toggles:
                if e["t_ms"] <= t:
                    st = bool(e.get("on"))
            return st

        # --- t0 / dispatch time per send.
        # voice_send.sinceEndOfVoiceMs is measured when the send is INITIATED (timer fired). The phone logs
        # voice_send at initiation, so t0 = t_log - sinceEov (cross-checked against phone_end_of_turn). The desktop
        # logs voice_send only after the dispatch returned (median +0.4 s, up to 2 s later), so for desktop t0 comes
        # from the last decision voice_turn_timer (t - sinceEndOfVoiceMs) and dispatch = t0 + sinceEov.
        timers_all = [e for e in by["voice_turn_timer"] if e.get("src") == ui_src and "decision" in e and "sinceEndOfVoiceMs" in e]
        pre = []
        prev_dispatch = 0
        for s_ in sends:
            sinceEov = s_.get("sinceEndOfVoiceMs")
            t_log = s_["t_ms"]
            t0_ = None
            src_t0 = None
            if isinstance(sinceEov, (int, float)):
                if transport == "phone":
                    t0_ = t_log - sinceEov
                    src_t0 = "voice_send.t - sinceEndOfVoiceMs (phone logs at initiation)"
                else:
                    tc = [e for e in timers_all if prev_dispatch <= e["t_ms"] <= t_log]
                    if tc:
                        t0_ = tc[-1]["t_ms"] - tc[-1]["sinceEndOfVoiceMs"]
                        src_t0 = "last decision voice_turn_timer.t - sinceEndOfVoiceMs (desktop voice_send is logged after dispatch)"
                    else:
                        t0_ = t_log - sinceEov
                        src_t0 = "voice_send.t - sinceEndOfVoiceMs (FALLBACK, desktop: biased late by the dispatch time)"
            t_disp = (t0_ + sinceEov) if t0_ is not None else t_log
            pre.append((t0_, src_t0, t_disp, t_log))
            prev_dispatch = t_disp

        for i, s in enumerate(sends):
            t0, t0_source, t_send, t_send_log = pre[i]
            t_next = pre[i + 1][2] if i + 1 < len(sends) else 10 ** 15
            sinceEov = s.get("sinceEndOfVoiceMs")
            row = {"session": sid, "turn_index": i, "device": transport, "device_name": device_name,
                   "provider": provider, "model": model, "tts_engine": meta.get("tts_engine"),
                   "send_reason": s.get("reason"), "delivery": s.get("delivery"),
                   "segments": s.get("segments"), "send_chars": s.get("chars"),
                   "t_send_ms": t_send, "t_send_logged_ms": t_send_log, "t0_source": t0_source}
            row["just_listen"] = bool(s.get("reason") == "listen_only_send" or str(s.get("submissionId") or "").startswith("listen-")
                                      or listen_on_at(t_send))
            join = []
            # ---- endpoint / segment / transcript
            t_end_of_turn = None
            if transport == "phone" and t0 is not None:
                cands = [e for e in by["phone_end_of_turn"] if t0 - 400 <= e["t_ms"] - e.get("msSinceVoiced", 0) <= t0 + 400
                         and not e.get("bargeIn")]
                if cands:
                    c = min(cands, key=lambda e: abs(e["t_ms"] - e.get("msSinceVoiced", 0) - t0))
                    t_end_of_turn = c["t_ms"]
                    row["endpoint_silence_ms"] = c.get("msSinceVoiced")
                    row["endpoint_reason"] = c.get("reason")
                    row["t0_check_ms"] = (c["t_ms"] - c.get("msSinceVoiced", 0)) - t0
                else:
                    join.append("no matching phone_end_of_turn")
            src_name = "phone" if transport == "phone" else "desktop"
            segs = [e for e in mac_ev if e.get("event") == "segment_received" and e.get("source") == src_name]
            trs = [e for e in mac_ev if e.get("event") == "transcript_ready" and e.get("source") == src_name
                   and not e.get("empty")]
            tr = None
            if t0 is not None:
                cand = [e for e in trs if t0 - 200 <= e["t_ms"] <= t_send + 50]
                # the transcript of the LAST speech before the send: closest after t0
                if cand:
                    tr = min(cand, key=lambda e: abs(e["t_ms"] - (t0 + 600)) if False else e["t_ms"])
                    # prefer the last transcript before send that is after t0 (final segment of the turn)
                    tr = max(cand, key=lambda e: e["t_ms"])
            if tr is not None:
                seg = next((e for e in segs if e.get("id") == tr.get("id")), None)
                row["t_segment_received_ms"] = seg["t_ms"] if seg else None
                row["t_transcript_ready_ms"] = tr["t_ms"]
                for k in ("silero_ms", "parakeet_ms", "smart_turn_ms", "total_ms", "audio_ms", "turn_score", "gate_result"):
                    row["stt_" + k] = tr.get(k)
                row["stt_gated_total_ms"] = tr.get("total_ms")
                if seg is None:
                    join.append("transcript without segment_received")
                else:
                    row["segment_to_transcript_ms"] = tr["t_ms"] - seg["t_ms"]
                row["stt_engine"] = "parakeet (gated: silero VAD + parakeet + Smart Turn) on the Mac"
                # client receipt of the transcript
                vs = [e for e in by["voice_segment"] if e.get("src") == ui_src and e.get("chars") == len(tr.get("text") or "")
                      and tr["t_ms"] - 150 <= e["t_ms"] <= tr["t_ms"] + 4000]
                if vs:
                    row["t_client_segment_ms"] = min(vs, key=lambda e: abs(e["t_ms"] - tr["t_ms"]))["t_ms"]
                else:
                    join.append("client voice_segment not matched")
            else:
                join.append("no non-empty transcript_ready between t0 and send")
            # timer decision (last before send)
            timers = [e for e in by["voice_turn_timer"] if e.get("src") == ui_src and "decision" in e and e["t_ms"] <= t_send_log]
            if timers and t0 is not None:
                tm = [e for e in timers if e["t_ms"] >= t0]
                if tm:
                    tm = tm[-1]
                    row["t_timer_decision_ms"] = tm["t_ms"]
                    row["timer_target_ms"] = tm.get("targetMs")
                    row["timer_delay_ms"] = tm.get("delayMs")
                    row["timer_rule"] = tm.get("rule")
                    row["turn_complete_score"] = tm.get("turnComplete")
            holds = [e for e in by["voice_turn_hold_released"] if e.get("src") == ui_src and t0 is not None and t0 <= e["t_ms"] <= t_send]
            if holds:
                row["hold_released_why"] = holds[-1].get("why")
            # ---- ack cue
            if transport == "phone":
                ch = [e for e in by["voice_sent_chime"] if e.get("src") == "phone" and t_send <= e["t_ms"] <= t_send + 6000]
                if ch:
                    row["ack_cue"] = {"kind": "sent_chime", "played": ch[0].get("played"), "t_ms": ch[0]["t_ms"], "since_send_ms": ch[0]["t_ms"] - t_send}
                    row["t_sent_chime_ms"] = ch[0]["t_ms"]
            else:
                cues = [e for e in by["voice_cue_trigger"] if t0 is not None and t0 <= e["t_ms"] <= t_send]
                if cues:
                    row["ack_cue"] = {"kind": "voice_cue", "played": cues[0].get("played"), "t_ms": cues[0]["t_ms"], "eos_to_cue_ms": cues[0]["t_ms"] - t0}
            # ---- mac launch phases
            tre = [e for e in by["turn_received"] if t_send - 100 <= e["t_ms"] < min(t_next, t_send + 15000)]
            if tre:
                row["t_turn_received_ms"] = tre[0]["t_ms"]
            locked = [e for e in mac_ev if e.get("event") == "call_turn_phase" and e.get("phase") == "launch.state_locked"
                      and t_send - 100 <= e["t_ms"] < min(t_next, t_send + 15000)]
            phases = {}
            if locked:
                a0 = locked[0]["t_ms"]
                nxt = [e for e in mac_ev if e.get("event") == "call_turn_phase" and e.get("phase") == "launch.state_locked" and e["t_ms"] > a0]
                a1 = nxt[0]["t_ms"] if nxt else 10 ** 15
                for e in mac_ev:
                    if e.get("event") == "call_turn_phase" and a0 <= e["t_ms"] < a1 and e.get("phase") not in phases:
                        phases[e["phase"]] = e["t_ms"]
                for e in mac_ev:
                    if e.get("event") == "call_turn_note" and e.get("note") == "model" and a0 <= e["t_ms"] < a1:
                        row["provider"] = e.get("provider") or provider
                        row["model"] = e.get("model") or model
                row["mode"] = "launch"
            else:
                if s.get("delivery") == "steer":
                    row["mode"] = "steer"
                elif row.get("t_turn_received_ms"):
                    row["mode"] = "steer_inferred"  # Mac got the turn but no launch.* phases: message injected into a running turn
                else:
                    row["mode"] = "no_launch_phases"
            row["phases_ms"] = phases
            rp = [r for r in reply_phase if t_send - 300 <= r["t"] <= t_send + 6000]
            if rp:
                row["dispatch_command"] = rp[0]["command"]
                row["dispatch_host_call_ms"] = rp[0]["host_call_ms"]
                if rp[0]["command"] == "steer_message":
                    row["mode"] = "steer"
            # ---- reply: first voice_chunk seq 0 between this send and the next
            chunks = [e for e in by["voice_chunk"] if e.get("src") == ui_src and t_send < e["t_ms"] < t_next]
            ch0 = next((e for e in chunks if e.get("chunk_seq") == 0), None)
            row["audible"] = False
            if ch0 is None:
                row["no_reply_reason"] = "no voice_chunk before next send"
            else:
                utt = ch0.get("utterance")
                row["utterance"] = utt
                row["t_first_chunk_ms"] = ch0["t_ms"]
                row["first_chunk_chars"] = ch0.get("chars")
                row["first_chunk_since_first_text_ms"] = ch0.get("sinceFirstTextMs")
                row["first_chunk_join"] = ch0.get("join")
                row["t_first_text_client_ms"] = ch0["t_ms"] - (ch0.get("sinceFirstTextMs") or 0)
                row["t_first_delta_ms"] = phases.get("first_delta")
                row["t_first_spoken_text_ms"] = phases.get("first_spoken_text")
                rft = [e for e in by["call.reply_first_text"] if e.get("src") == "phone"
                       and abs(e.get("phone_received_ms", 0) - row["t_first_text_client_ms"]) < 1500]
                if rft:
                    r = min(rft, key=lambda e: abs(e.get("phone_received_ms", 0) - row["t_first_text_client_ms"]))
                    row["t_mac_first_text_ms"] = r.get("mac_first_text_ms")
                    row["t_phone_first_text_ms"] = r.get("phone_received_ms")
                    row["feed_source"] = r.get("source")
                tsy = [e for e in by["voice_tts_start"] if e.get("src") == ui_src and ch0["t_ms"] <= e["t_ms"] < t_next]
                if tsy:
                    row["t_tts_start_ms"] = tsy[0]["t_ms"]
                # TTS timings + first audible
                if transport == "phone":
                    syn = [e for e in by["tts_synth"] if e.get("reply") == utt and e.get("seq") == 0 and e["t_ms"] >= ch0["t_ms"] - 1000]
                    if syn:
                        e = syn[0]
                        row["tts_engine_used"] = "local Qwen3 MLX on the Mac (tts_synth), audio shipped to the phone"
                        row["tts_queue_wait_ms"] = e.get("queue_wait_ms")
                        row["tts_gen_ms"] = e.get("gen_ms")
                        row["tts_audio_ms"] = e.get("audio_ms")
                        row["t_tts_done_mac_ms"] = e.get("mac_done_ms")
                        row["first_chunk_words"] = words(e.get("text"))
                    rx = [e for e in by["voice_synth_rx"] if e.get("utterance") == utt and e.get("chunk_seq") == 0 and e["t_ms"] >= ch0["t_ms"] - 1000]
                    if rx:
                        e = rx[0]
                        row["t_synth_requested_ms"] = e.get("jsRequestedAt")
                        row["t_synth_received_ms"] = e.get("jsReceivedAt")
                        row["tts_request_ms"] = e.get("requestMs")
                    hh = [e for e in by["voice_satellite_hold_released"] if e.get("utterance") == utt and e["t_ms"] >= ch0["t_ms"] - 500]
                    if hh:
                        row["satellite_hold_ms"] = hh[0].get("heldMs")
                    pi = [e for e in by["voice_play_invoke"] if e.get("utterance") == utt and e.get("chunk_seq") == 0 and e["t_ms"] >= ch0["t_ms"] - 500]
                    if pi:
                        row["t_play_invoke_ms"] = pi[0].get("at")
                    sc = [e for e in by["voice_satellite_chunk"] if e.get("utterance") == utt and e.get("chunk_seq") == 0 and e["t_ms"] >= ch0["t_ms"] - 500]
                    if sc and sc[0].get("playStart"):
                        row["t_first_audio_ms"] = sc[0]["playStart"]
                        row["first_audio_source"] = "voice_satellite_chunk.playStart (phone clock)"
                else:
                    lts = [e for e in by["local_tts_played"] if e.get("utterance") == utt and e.get("seq") == 0 and abs(e.get("text_ts", 0) - row["t_first_text_client_ms"]) < 800]
                    lss = [e for e in by["local_tts_sentence"] if e.get("utterance") == utt and e.get("seq") == 0 and abs(e.get("text_ts", 0) - row["t_first_text_client_ms"]) < 800]
                    vp = [e for e in by["voice_played"] if e.get("src") == ui_src and e.get("utterance") == utt and e.get("chunk_seq") == 0 and ch0["t_ms"] <= e["t_ms"]]
                    if lss:
                        e = lss[0]
                        row["tts_engine_used"] = "local Qwen3 MLX in-app (local_tts_chunk)"
                        row["tts_ttfa_ms"] = e.get("ttfa_ms")
                        row["tts_gen_ms"] = e.get("gen_ms")
                        row["tts_rtf"] = e.get("rtf")
                        row["tts_queue_wait_ms"] = e.get("queued_ms")
                        row["tts_audio_ms"] = e.get("audio_ms")
                        row["t_synth_received_ms"] = e.get("recv_ts")
                        row["t_synth_requested_ms"] = e.get("text_ts")
                        if e.get("text") and (e.get("chars") or 0) < 78:
                            row["first_chunk_words"] = words(e["text"])
                    if lts:
                        e = lts[0]
                        row["t_first_audio_ms"] = e["play_start_ts"]
                        row["first_audio_source"] = "local_tts played.play_start_ts (native.log)"
                        row["tts_out_latency_ms"] = e.get("out_latency_ms")
                    elif vp and vp[0].get("textToAudioMs") is not None:
                        row["t_first_audio_ms"] = row["t_first_text_client_ms"] + vp[0]["textToAudioMs"]
                        row["first_audio_source"] = "first_text_t + voice_played.textToAudioMs (desktop-ui; measured from first text arrival)"
                        row["tts_engine_used"] = row.get("tts_engine_used") or "inferred local TTS (no local_tts log for this session)"
                    if lts and vp and vp[0].get("textToAudioMs") is not None:
                        row["_check_textToAudio_vs_play_start_ms"] = (row["t_first_text_client_ms"] + vp[0]["textToAudioMs"]) - lts[0]["play_start_ts"]
                if "first_chunk_words" not in row:
                    row["first_chunk_words"] = None
                    row["first_chunk_words_est"] = round((ch0.get("chars") or 0) / 5.6, 1)
                if row.get("t_first_audio_ms"):
                    row["audible"] = True
                else:
                    row["no_reply_reason"] = "chunk emitted but no play start logged"
            # ---- barge-in during the reply window
            t_win_end = t_next
            bi = [e for e in ev if e["t_ms"] > t_send and e["t_ms"] < t_win_end and (
                (e.get("event") in ("voice_barge_in_triggered", "phone_barge_in_triggered") and e.get("ignored") is None and e.get("src") in (ui_src,))
                or (e.get("event") == "voice_playback_finished" and e.get("reason") == "interrupted" and e.get("src") == ui_src)
                or (e.get("event") == "voice_reply_superseded" and e.get("src") == ui_src))]
            row["barge_in"] = bool(bi)
            row["barge_in_events"] = sorted(set(e["event"] for e in bi))
            if bi and row.get("t_first_audio_ms"):
                row["barge_in_after_audio_start"] = min(e["t_ms"] for e in bi) >= row["t_first_audio_ms"]
            # ---- totals and stage deltas
            if t0 is not None:
                row["t0_end_of_speech_ms"] = t0
                if row.get("t_first_audio_ms"):
                    row["total_ms"] = row["t_first_audio_ms"] - t0
                    row["send_to_audio_ms"] = row["t_first_audio_ms"] - t_send
                if row.get("t_sent_chime_ms"):
                    row["eos_to_chime_ms"] = row["t_sent_chime_ms"] - t0
            st = {}

            def d(name, a_, b_):
                if a_ is not None and b_ is not None:
                    st[name] = b_ - a_
            if t0 is not None:
                d("s1_endpoint_silence", t0, t_end_of_turn if transport == "phone" else row.get("t_segment_received_ms"))
                if transport == "phone":
                    d("s2_upload_to_mac", t_end_of_turn, row.get("t_segment_received_ms"))
                d("s3_stt_gated", row.get("t_segment_received_ms"), row.get("t_transcript_ready_ms"))
                if transport == "phone":
                    d("s4_transcript_to_phone", row.get("t_transcript_ready_ms"), row.get("t_client_segment_ms"))
                d("s5_turn_hold_and_timer", row.get("t_client_segment_ms") or row.get("t_transcript_ready_ms"), t_send)
                if transport == "phone":
                    d("s6_send_to_mac", t_send, row.get("t_turn_received_ms"))
                else:
                    d("s6_send_to_launch", t_send, phases.get("launch.state_locked"))
            ph = phases
            pe = lambda k: ph.get(k)
            anchor = pe("launch.state_locked")
            d("s7a_launch_state_to_worker", anchor, pe("worker.started"))
            d("s7b_worker_prep_to_command", pe("worker.started"), pe("run_turn.command_ready"))
            d("s7c_spawn_and_initialize", pe("run_turn.command_ready"), pe("codex.initialized") or pe("claude.initialized"))
            d("s7d_thread_resume", pe("codex.initialized"), pe("codex.thread_resumed"))
            d("s7e_dispatch_to_turn_start", pe("codex.thread_resumed"), pe("codex.turn_start_sent") or pe("claude.prompt_sent"))
            sent = pe("codex.turn_start_sent") or pe("claude.prompt_sent")
            d("s8_model_to_first_delta", sent, pe("first_delta"))
            d("s9_first_delta_to_spoken", pe("first_delta"), pe("first_spoken_text"))
            # reply path
            mac_ft = pe("first_spoken_text") or row.get("t_mac_first_text_ms")
            if transport == "phone" and row.get("t_first_chunk_ms"):
                # only trust the feed delay when call.reply_first_text was matched to this reply (|phone_received - chunk first text| < 1.5 s)
                d("s10_feed_mac_to_phone", row.get("t_mac_first_text_ms"), row.get("t_phone_first_text_ms"))
                if row.get("t_mac_first_text_ms") is None:
                    join.append("phone: no call.reply_first_text matched to this reply -> s10 unavailable")
                    if pe("first_spoken_text") is not None:
                        row["mac_first_spoken_to_client_first_text_ms_UNVERIFIED"] = row["t_first_text_client_ms"] - pe("first_spoken_text")
                d("s11_chunker_first_text_to_chunk", row.get("t_first_text_client_ms"), row.get("t_first_chunk_ms"))
            elif row.get("t_first_chunk_ms"):
                d("s11_chunker_first_text_to_chunk", row.get("t_first_text_client_ms"), row.get("t_first_chunk_ms"))
            if transport == "phone":
                d("s12_chunk_to_synth_request", row.get("t_first_chunk_ms"), row.get("t_synth_requested_ms"))
                d("s13_synth_request_to_received", row.get("t_synth_requested_ms"), row.get("t_synth_received_ms"))
                d("s14_received_to_play_start", row.get("t_synth_received_ms"), row.get("t_first_audio_ms"))
            else:
                d("s12_chunk_to_tts_recv", row.get("t_first_chunk_ms"), row.get("t_synth_received_ms"))
                d("s14_received_to_play_start", row.get("t_synth_received_ms"), row.get("t_first_audio_ms"))
                if row.get("t_synth_received_ms") is None:
                    d("s12_14_chunk_to_play_start", row.get("t_first_chunk_ms"), row.get("t_first_audio_ms"))
            if t0 is not None:
                st["g1_t0_to_send"] = t_send - t0
                if sent is not None:
                    st["g2_send_to_model_start(launch)"] = sent - t_send
                if sent is not None and pe("first_delta") is not None:
                    st["g3_model_start_to_first_delta"] = pe("first_delta") - sent
                if pe("first_delta") is not None and row.get("t_first_audio_ms"):
                    st["g4_first_delta_to_audio(launch)"] = row["t_first_audio_ms"] - pe("first_delta")
                if row.get("tts_request_ms") is not None and row.get("tts_gen_ms") is not None:
                    st["m_tts_request_overhead"] = row["tts_request_ms"] - row["tts_gen_ms"] - (row.get("tts_queue_wait_ms") or 0)
            for k_, v_ in (("m_tts_gen", row.get("tts_gen_ms")), ("m_tts_queue_wait", row.get("tts_queue_wait_ms")),
                           ("m_tts_ttfa", row.get("tts_ttfa_ms")), ("m_satellite_hold", row.get("satellite_hold_ms")),
                           ("m_stt_gated_internal", row.get("stt_total_ms"))):
                if v_ is not None:
                    st[k_] = v_
            row["stages_ms"] = {k: round(v) for k, v in st.items()}
            row["join_notes"] = join
            # exclusion flags for stats
            row["usable"] = bool(row.get("audible") and row.get("total_ms") is not None and not row["just_listen"]
                                 and 0 < row["total_ms"] < 120000)
            if row.get("audible") and row.get("total_ms") is not None and not (0 < row["total_ms"] < 120000):
                row["usable"] = False
                row["join_notes"].append("total_ms out of range")
            rows.append(row)

            # ---- stream timings
            cs = []
            cum = 0
            texts = {}
            for e in by["tts_synth"]:
                if row.get("utterance") and e.get("reply") == row["utterance"]:
                    texts[e.get("seq")] = e.get("text")
            for e in by["local_tts_sentence"]:
                if row.get("utterance") and e.get("utterance") == row["utterance"] and e.get("text"):
                    texts.setdefault(int(e.get("seq")), e.get("text"))
            for e in chunks:
                if row.get("utterance") and e.get("utterance") != row["utterance"]:
                    continue
                cum += e.get("chars") or 0
                cs.append({"chunk_seq": e.get("chunk_seq"), "ms_since_send": e["t_ms"] - t_send, "ms_since_first_text": e.get("sinceFirstTextMs"),
                           "chars": e.get("chars"), "cum_chars": cum, "join": e.get("join"), "text": texts.get(e.get("chunk_seq"))})
            streams.append({"session": sid, "turn_index": i, "device": transport, "provider": row["provider"], "mode": row["mode"],
                            "usable": row["usable"],
                            "ms_first_delta_since_send": (phases["first_delta"] - t_send) if "first_delta" in phases else None,
                            "ms_first_spoken_text_since_send": (phases["first_spoken_text"] - t_send) if "first_spoken_text" in phases else None,
                            "ms_first_audio_since_send": row.get("send_to_audio_ms"),
                            "chunks": cs,
                            "note": "no per-delta text timing is logged; only first_delta, first_spoken_text and chunker-emitted chunks (voice_chunk) with chars/join"})

    # ------------------------------------------------------------------ stats
    usable = [r for r in rows if r["usable"]]
    stage_names = sorted({k for r in usable for k in r["stages_ms"]})
    order = lambda k: ((int(re.match(r"s(\d+)", k).group(1)) if k.startswith("s") else 99 if k.startswith("m") else 98), k)
    stage_names.sort(key=order)

    def stats_for(rs):
        out = {"n_turns": len(rs), "total_ms": summarize([r["total_ms"] for r in rs]),
               "send_to_audio_ms": summarize([r["send_to_audio_ms"] for r in rs]), "stages": {}}
        for k in stage_names:
            out["stages"][k] = summarize([r["stages_ms"].get(k) for r in rs])
        ranked_med = sorted([(v["median"], k) for k, v in out["stages"].items() if v.get("n", 0) >= 3 and k.startswith("s")], reverse=True)[:3]
        ranked_p90 = sorted([(v["p90"], k) for k, v in out["stages"].items() if v.get("n", 0) >= 3 and k.startswith("s")], reverse=True)[:3]
        out["top3_by_median"] = [(k, m) for m, k in ranked_med]
        out["top3_by_p90"] = [(k, m) for m, k in ranked_p90]
        bk = Counter()
        for r in rs:
            t = r["total_ms"] / 1000.0
            bk["<1.5s" if t < 1.5 else "1.5-2.5s" if t < 2.5 else "2.5-4s" if t < 4 else "4-7s" if t < 7 else ">7s"] += 1
        out["buckets"] = {b: bk.get(b, 0) for b in ["<1.5s", "1.5-2.5s", "2.5-4s", "4-7s", ">7s"]}
        return out

    for r in rows:
        r["mode_group"] = "steer" if str(r["mode"]).startswith("steer") else r["mode"]
    stats = {"all": stats_for(usable)}
    for key in ("provider", "device", "mode_group"):
        for v in sorted({str(r.get(key)) for r in usable}):
            stats[f"{key}={v}"] = stats_for([r for r in usable if str(r.get(key)) == v])
    for dev_ in ("phone", "desktop"):
        for m_ in ("launch", "steer"):
            stats[f"{dev_}+{m_}"] = stats_for([r for r in usable if r["mode_group"] == m_ and r["device"] == dev_])
    stats["barge_in_turns_usable"] = sum(1 for r in usable if r["barge_in"])
    stats["counts"] = {"sessions_total": len(glob.glob(f"{sess_dir}/2*")), "sessions_with_sends": len({r["session"] for r in rows}),
                       "rows_total": len(rows), "rows_usable": len(usable),
                       "rows_just_listen": sum(r["just_listen"] for r in rows),
                       "rows_no_audio": sum(1 for r in rows if not r["audible"]),
                       "rows_barge_in": sum(r["barge_in"] for r in rows),
                       "date_range": [min(r["t_send_ms"] for r in rows), max(r["t_send_ms"] for r in rows)] if rows else None}
    stats["no_audio_breakdown"] = dict(Counter((r.get("no_reply_reason"), "barge_in" if r["barge_in"] else "no_barge_in") for r in rows if not r["audible"] and not r["just_listen"]).most_common())
    stats["no_audio_breakdown"] = {f"{k[0]} | {k[1]}": v for k, v in Counter((r.get("no_reply_reason"), "barge_in" if r["barge_in"] else "no_barge_in") for r in rows if not r["audible"] and not r["just_listen"]).items()}
    stats["s5_by_timer_target_ms"] = {str(t): summarize([r["stages_ms"].get("s5_turn_hold_and_timer") for r in usable if r.get("timer_target_ms") == t]) for t in sorted({r.get("timer_target_ms") for r in usable if r.get("timer_target_ms") is not None})}
    stats["first_chunk_words"] = summarize([r["first_chunk_words"] for r in usable if r.get("first_chunk_words") is not None])
    stats["ack_cue"] = {"turns_with_cue": sum(1 for r in rows if r.get("ack_cue")), "played_true": sum(1 for r in rows if r.get("ack_cue") and r["ack_cue"].get("played")),
                        "phone_sent_chime_since_send_ms": summarize([r["ack_cue"]["since_send_ms"] for r in rows if r.get("ack_cue") and r["ack_cue"]["kind"] == "sent_chime"]),
                        "eos_to_chime_ms": summarize([r.get("eos_to_chime_ms") for r in usable]),
                        "desktop_eos_to_cue_ms": summarize([r["ack_cue"].get("eos_to_cue_ms") for r in rows if r.get("ack_cue") and r["ack_cue"]["kind"] == "voice_cue"])}
    stats["skipped_sessions"] = skipped
    stats["clock_check"] = {"n": len(clock), "min_ms": min(clock) if clock else None, "median_ms": statistics.median(clock) if clock else None,
                            "note": "jsReceivedAt(phone) - macDoneMs(mac) for the same synth: upper bound on |phone-mac clock offset| + LAN/IPC delay"}
    t0chk = [r["t0_check_ms"] for r in rows if "t0_check_ms" in r]
    stats["t0_cross_check_ms"] = summarize([abs(x) for x in t0chk])
    pl = [r["_check_textToAudio_vs_play_start_ms"] for r in rows if "_check_textToAudio_vs_play_start_ms" in r]
    stats["desktop_textToAudio_vs_play_start_ms"] = {"n": len(pl), "values": [round(x) for x in pl]}

    os.makedirs(a.out, exist_ok=True)
    json.dump(rows, open(f"{a.out}/baseline_turns.json", "w"), indent=1)
    json.dump(streams, open(f"{a.out}/stream_timings.json", "w"), indent=1)
    json.dump(stats, open(f"{a.out}/baseline_stats.json", "w"), indent=1)
    if not a.quiet:
        print(json.dumps({"counts": stats["counts"], "all": stats["all"], "clock_check": stats["clock_check"],
                          "t0_cross_check_ms": stats["t0_cross_check_ms"]}, indent=1))


if __name__ == "__main__":
    main()
