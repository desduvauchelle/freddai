#!/usr/bin/env python3
"""Offline simulation on the already-extracted call timing data. COMPUTED, NOT RUN: nothing here plays audio,
launches the app or touches the network. Reads /tmp/call-latency-bench/{baseline_turns.json,sessions/*/events.jsonl},
writes only under --out (default /tmp/call-latency-bench/sim). Never prints transcript text (text fields are not read).

  python3 scripts/call-latency-bench/simulate.py [--ttfa-ms 600] [--seed 1234] [--base /tmp/call-latency-bench] [--out ...]

PART A  counterfactual latency (end of speech -> first audible audio) for experiments E1..E7 (+ combined).
PART B  waiting-sound policy simulation (cue timing) incl. existing feedback, silence, and a rerun on the E1+E4+E5 timeline.
Also a synthetic sanity check (4 hand-made turns) -> sim/synthetic.txt.

Model of the send time (from packages/app/src/desktop/voiceCall.ts armTurnTimer):
  fireAt = max(voiceEnd + target, clientTranscriptArrival + minAfterTranscript)   target 800 (complete) / 3000 (unfinished),
  min 150 (complete) / 300 (unfinished). The row's observed send = decision + delayMs (+ small slack).
"""
import argparse, bisect, collections, glob, itertools, json, os, random, statistics

CUE_MS = 250            # sound cue length (150-350 ms range, midpoint)
AUDIO_CANCEL_MS = 250   # cue cancelled if reply audio starts within this long after its scheduled time
NEAR_AUDIO_MS = 300     # "ends less than 300 ms before reply audio"
HANDOVER_MS = 50
MAX_WINDOW_MS = 70000   # cap for a cue chain with no stop event (longest observed total is 68 s)
DESKTOP_ENDPOINT_MS = 700   # desktop segment close after end of voice (median of s1 for desktop rows = 695)
PHONE_HOP_MS = 230          # transcript Mac -> phone (median s4 = 229)


def pct(xs, p):
    xs = sorted(xs)
    if not xs:
        return None
    k = (len(xs) - 1) * p / 100.0
    lo, hi = int(k), min(int(k) + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (k - lo)


def summ(xs):
    xs = [x for x in xs if x is not None]
    if not xs:
        return {"n": 0}
    return {"n": len(xs), "median": round(pct(xs, 50)), "p75": round(pct(xs, 75)), "p90": round(pct(xs, 90)), "max": round(max(xs))}


# ---------------------------------------------------------------- event extraction
def load_session_context(base, rows):
    """Per session: speech starts (client clock), real segments (voice start/end, transcript time, score), played cues."""
    by_sess = collections.defaultdict(list)
    for r in rows:
        by_sess[r["session"]].append(r)
    ctx = {}
    for sid, rs in by_sess.items():
        dev = rs[0]["device"]
        ui_src = "phone" if dev == "phone" else "desktop-ui"
        src_name = "phone" if dev == "phone" else "desktop"
        ev = []
        for line in open(f"{base}/sessions/{sid}/events.jsonl"):
            try:
                ev.append(json.loads(line))
            except Exception:
                pass
        ev.sort(key=lambda e: e["t_ms"])
        if dev == "phone":
            starts = [e["t_ms"] for e in ev if e["event"] == "phone_speech_start"]
        else:
            starts = [e["t_ms"] for e in ev if e["event"] == "voice_input_started" and e.get("src") == "desktop-ui"]
        starts.sort()
        segs_recv = [e for e in ev if e["event"] == "segment_received" and e.get("source") == src_name]
        trs = {e["id"]: e for e in ev if e["event"] == "transcript_ready" and e.get("source") == src_name}
        eots = [e for e in ev if e["event"] == "phone_end_of_turn"] if dev == "phone" else []
        used = set()
        segs = []
        for sr in segs_recv:
            tr = trs.get(sr["id"])
            v_end = None
            if dev == "phone":
                for i, e in enumerate(eots):
                    if i in used:
                        continue
                    if 0 <= sr["t_ms"] - e["t_ms"] <= 15000:
                        used.add(i)
                        v_end = e["t_ms"] - e.get("msSinceVoiced", 0)
                        break
            else:
                v_end = sr["t_ms"] - DESKTOP_ENDPOINT_MS
            segs.append({"id": sr["id"], "seg_t": sr["t_ms"], "v_end": v_end, "tr_t": tr["t_ms"] if tr else None,
                         "empty": bool(tr.get("empty")) if tr else True, "score": tr.get("turn_score") if tr else None})
        segs.sort(key=lambda s: (s["v_end"] is None, s["v_end"] or 0))
        prev_end = -1
        for s in segs:
            if s["v_end"] is None:
                s["v_start"] = None
                continue
            i = bisect.bisect_right(starts, prev_end)
            s["v_start"] = starts[i] if i < len(starts) and starts[i] <= s["v_end"] + 50 else None
            prev_end = s["v_end"]
        timers = [e for e in ev if e["event"] == "voice_turn_timer" and e.get("src") == ui_src and "decision" in e and "sinceEndOfVoiceMs" in e]
        cues = []
        if dev == "desktop":
            cues = [{"t": e["t_ms"], "dur": 300} for e in ev if e["event"] == "voice_cue_trigger" and e.get("src") == "desktop-ui" and e.get("played")]
        ctx[sid] = {"device": dev, "starts": starts, "segs": segs, "timers": timers, "cues": cues, "has_client_events": len(starts) > 0}
    return ctx


def attach_turn_structure(rows, ctx):
    """Attach to every row: real segments of the turn, pause gaps, next-speech/next-send info, existing cues."""
    by_sess = collections.defaultdict(list)
    for r in rows:
        by_sess[r["session"]].append(r)
    for sid, rs in by_sess.items():
        c = ctx[sid]
        rs.sort(key=lambda r: r["t_send_ms"])
        prev_send = -1
        for i, r in enumerate(rs):
            r["_ctx"] = c
            r["_next_send"] = rs[i + 1]["t_send_ms"] if i + 1 < len(rs) else None
            ts = r["t_send_ms"]
            real = [s for s in c["segs"] if not s["empty"] and s["v_end"] is not None and prev_send < s["v_end"] <= ts + 50]
            r["_segs"] = real
            gaps = []
            for a, b in zip(real, real[1:]):
                if b.get("v_start") is None:
                    continue
                e, s_next = a["v_end"], b["v_start"]
                hop = PHONE_HOP_MS if r["device"] == "phone" else 10
                tcl = (a["tr_t"] or e) + hop
                # old target: the decision that was armed for this segment if logged, else by Smart Turn score
                tgt = None
                for t in c["timers"]:
                    if abs((t["t_ms"] - t["sinceEndOfVoiceMs"]) - e) <= 300 and t["t_ms"] <= s_next + 50:
                        tgt = t.get("targetMs")
                        break
                if tgt is None:
                    tgt = 800 if (a["score"] is not None and a["score"] >= 0.5) else 3000
                gaps.append({"e": e, "s_next": s_next, "gap": s_next - e, "old_target": tgt, "tcl": tcl})
            r["_gaps"] = gaps
            prev_send = ts
            if c["has_client_events"]:
                st = c["starts"]
                j = bisect.bisect_right(st, r["t0_end_of_speech_ms"]) if r.get("t0_end_of_speech_ms") else len(st)
                r["_starts_after_t0"] = st[j:]
            else:
                r["_starts_after_t0"] = []
            # existing feedback cues (what really played)
            ex = []
            if r["device"] == "phone":
                ac = r.get("ack_cue")
                if ac and ac.get("played") and ac.get("t_ms"):
                    ex.append({"t": ac["t_ms"], "dur": 160, "pause": False})
            else:
                lo = (rs[i - 1]["t_send_ms"] if i else -1)
                t0 = r.get("t0_end_of_speech_ms")
                stop = r.get("t_first_audio_ms") or r["_next_send"] or (ts + 5000)
                for q in c["cues"]:
                    if lo < q["t"] <= max(stop, ts):
                        is_pause = any(abs(q["t"] - (g["e"] + DESKTOP_ENDPOINT_MS)) < 1200 for g in gaps) and (t0 is None or q["t"] < t0 + 300 and q["t"] < ts)
                        ex.append({"t": q["t"], "dur": q["dur"], "pause": bool(is_pause)})
            r["_existing"] = ex


# ---------------------------------------------------------------- PART A: counterfactual latency
def hold_model(r, target_new=None, x_shift=0):
    """Return (old_fire, new_fire_core, ok). t_dec' = t_dec - x_shift (transcript/decision earlier by x)."""
    need = ("t0_end_of_speech_ms", "t_timer_decision_ms", "timer_delay_ms", "timer_target_ms")
    if any(r.get(k) is None for k in need):
        return None
    t0, tdec, delay, T = r["t0_end_of_speech_ms"], r["t_timer_decision_ms"], r["timer_delay_ms"], r["timer_target_ms"]
    tcl = r.get("t_client_segment_ms") or r.get("t_transcript_ready_ms")
    if tcl is None:
        return None
    mn = 300 if T == 3000 else 150
    old_fire = tdec + delay
    cand = max(t0 + (target_new if target_new is not None else T), tcl - x_shift + mn)
    new_core = max(tdec - x_shift, min(old_fire, cand))
    return old_fire, new_core


def model_check(rows):
    """How well max(voiceEnd+target, clientTranscript+min) reproduces the observed decision+delay (validity of the hold model)."""
    diffs = []
    for r in rows:
        if r.get("timer_target_ms") not in (800, 3000) or r.get("t_client_segment_ms") is None or r.get("timer_delay_ms") is None or r.get("t_timer_decision_ms") is None:
            continue
        mn = 300 if r["timer_target_ms"] == 3000 else 150
        pred = max(r["t0_end_of_speech_ms"] + r["timer_target_ms"], r["t_client_segment_ms"] + mn)
        obs = r["t_timer_decision_ms"] + r["timer_delay_ms"]
        if r["timer_delay_ms"] > 0:
            diffs.append(obs - pred)
    return summ([abs(x) for x in diffs]) | {"signed_median": round(pct(diffs, 50)) if diffs else None}


def savings(r, opts, ttfa_ms):
    """Per-turn savings (ms) for the experiment set `opts`, applied in causal order. Returns dict of parts and total, send_shift."""
    s = r["stages_ms"]
    out = {"e7": 0, "hold": 0, "e4_hop": 0, "e1": 0, "e5": 0, "e6": 0, "send_shift": 0}
    phases = r.get("phases_ms") or {}
    x = 0
    if opts.get("e7_ms"):
        if opts.get("e7_straight"):
            out["e7"] = opts["e7_ms"]
        else:
            x += opts["e7_ms"]
    if opts.get("e4") and r["device"] == "phone" and s.get("s4_transcript_to_phone") is not None and s.get("s6_send_to_mac") is not None:
        x += s["s4_transcript_to_phone"]
        out["e4_hop"] = s["s6_send_to_mac"]
    T_new = None
    if opts.get("e2_ms") and r.get("timer_target_ms") == 3000 and r["send_reason"] == "autosend_timer":
        T_new = opts["e2_ms"]
    if opts.get("e3_ms") and r.get("timer_target_ms") == 800 and r["send_reason"] == "autosend_timer":
        T_new = opts["e3_ms"]
    if (T_new is not None or x) and r["send_reason"] == "autosend_timer":
        hm = hold_model(r, T_new, x)
        if hm:
            old_fire, new_core = hm
            out["hold"] = max(0, old_fire - new_core)
    out["send_shift"] = out["hold"] + out["e4_hop"]
    if opts.get("e4") and r["device"] == "phone":
        pass
    if opts.get("e1") and r.get("mode") == "launch" and phases.get("launch.state_locked") and phases.get("codex.turn_start_sent") and r.get("t_transcript_ready_ms"):
        O = phases["codex.turn_start_sent"] - phases["launch.state_locked"]
        ts_new = phases["codex.turn_start_sent"] - out["send_shift"] - (out["e7"] if opts.get("e7_straight") else 0)
        tr_new = r["t_transcript_ready_ms"] - (opts.get("e7_ms", 0) if (opts.get("e7_ms") and not opts.get("e7_straight")) else 0)
        out["e1"] = max(0, min(O, ts_new - tr_new - HANDOVER_MS))
    if opts.get("e5") and r["device"] == "phone" and s.get("s13_synth_request_to_received") is not None:
        out["e5"] = max(0, s["s13_synth_request_to_received"] - ttfa_ms - 150)
    if opts.get("e6") and r.get("first_chunk_since_first_text_ms") is not None and r.get("t_first_chunk_ms") and r.get("t_first_text_client_ms"):
        s11 = r["t_first_chunk_ms"] - r["t_first_text_client_ms"]
        out["e6"] = max(0, s11 - 100)
    out["total"] = out["e7"] + out["hold"] + out["e4_hop"] + out["e1"] + out["e5"] + out["e6"]
    return out


def exp_defs():
    return [
        ("E1 overlap launch with hold", {"e1": True}),
        ("E2a unfinished hold 3000->2000", {"e2_ms": 2000}),
        ("E2b unfinished hold 3000->1500", {"e2_ms": 1500}),
        ("E3a complete target 800->500", {"e3_ms": 500}),
        ("E3b complete target 800->400", {"e3_ms": 400}),
        ("E4 phone: decide+send on the Mac", {"e4": True}),
        ("E5 phone: stream first chunk audio", {"e5": True}),
        ("E6 first-phrase chunk at text+100ms", {"e6": True}),
        ("E7a endpoint silence -100 (straight, spec)", {"e7_ms": 100, "e7_straight": True}),
        ("E7b endpoint silence -200 (straight, spec)", {"e7_ms": 200, "e7_straight": True}),
        ("E7a' endpoint -100 (hold-aware)", {"e7_ms": 100}),
        ("E7b' endpoint -200 (hold-aware)", {"e7_ms": 200}),
        ("ALL moderate (E1+E2a+E3a+E4+E5+E6+E7a')", {"e1": True, "e2_ms": 2000, "e3_ms": 500, "e4": True, "e5": True, "e6": True, "e7_ms": 100}),
        ("ALL aggressive (E1+E2b+E3b+E4+E5+E6+E7b')", {"e1": True, "e2_ms": 1500, "e3_ms": 400, "e4": True, "e5": True, "e6": True, "e7_ms": 200}),
    ]


def part_a(usable, ttfa_ms):
    res = {}
    for name, opts in exp_defs():
        entry = {}
        for grp, rs in (("phone", [r for r in usable if r["device"] == "phone"]), ("desktop", [r for r in usable if r["device"] == "desktop"]), ("all", usable)):
            sv = [(r, savings(r, opts, ttfa_ms)["total"]) for r in rs]
            aff = [(r, v) for r, v in sv if v > 0]
            new_all = [r["total_ms"] - v for r, v in sv]
            entry[grp] = {"n_usable": len(rs), "n_affected": len(aff),
                          "new_total_affected": summ([r["total_ms"] - v for r, v in aff]),
                          "new_total_all_turns": summ(new_all),
                          "baseline_total_all_turns": summ([r["total_ms"] for r in rs]),
                          "median_saving_affected": round(pct([v for _, v in aff], 50)) if aff else 0,
                          "median_saving_all_turns": round(pct([v for _, v in sv], 50))}
        res[name] = entry
    return res


def harm_counts(rows):
    """Resumptions that a shorter hold would have cut off (user paused longer than T' but less than the old target)."""
    out = {}
    elig = [r for r in rows if not r["just_listen"] and r["_ctx"]["has_client_events"]]
    for label, old_t, mn, targets in (("E2 unfinished(3000)", 3000, 300, (2000, 1500)), ("E3 complete(800)", 800, 150, (500, 400))):
        for T in targets:
            for grp in ("phone", "desktop", "all"):
                rs = [r for r in elig if grp == "all" or r["device"] == grp]
                gaps_old = [(r, g) for r in rs for g in r["_gaps"] if g["old_target"] == old_t]
                harm = [(r, g) for r, g in gaps_old if g["s_next"] > max(g["e"] + T, g["tcl"] + mn)]
                out[f"{label} -> {T} [{grp}]"] = {"turns_assessed": len(rs), "pauses_in_class": len(gaps_old), "split_by_shorter_hold": len(harm),
                                                 "turns_with_a_split": len({id(r) for r, _ in harm}),
                                                 "gap_ms_of_splits_median": round(pct([g["gap"] for _, g in harm], 50)) if harm else None}
    return out


# ---------------------------------------------------------------- PART B: cue policies
class Policy:
    def __init__(self, anchor, delay, repeat):
        self.anchor, self.delay, self.repeat = anchor, delay, repeat
        self.name = f"{anchor}|{delay}ms|{repeat}"


def chain_offsets(pol, rng):
    """Offsets (ms from anchor) of the scheduled cues of one chain."""
    t = pol.delay
    offs = [t]
    if pol.repeat == "none":
        return offs
    if pol.repeat == "every3s":
        while t < MAX_WINDOW_MS:
            t += 3000 + rng.uniform(-400, 400)
            offs.append(t)
        return offs
    if pol.repeat == "slowing":
        for gap in (3000, 4500, 6000):
            t += gap
            offs.append(t)
        return offs
    raise ValueError(pol.repeat)


def play_chain(anchor_t, offs, stop_t, stop_kind, audio_t):
    """Apply cancel/cut rules. Returns list of played cues {t, cut, near_audio}. stop_kind 'audio' | 'user' | 'none'."""
    played = []
    for o in offs:
        c = anchor_t + o
        if c >= stop_t:
            break
        if stop_kind == "audio" and 0 <= stop_t - c < AUDIO_CANCEL_MS:
            break  # would butt against speech: cancelled
        cut = stop_kind == "user" and (stop_t - c) < CUE_MS
        near = audio_t is not None and 0 <= audio_t - (c + CUE_MS) < NEAR_AUDIO_MS
        played.append({"t": c, "cut": cut, "near_audio": near})
        if cut:
            break
    return played


def first_after(sorted_list, x):
    i = bisect.bisect_right(sorted_list, x)
    return sorted_list[i] if i < len(sorted_list) else None


def sim_turn(r, pol, seed, t_send=None, t_audio="orig", idx=0):
    """Simulate one policy on one turn. Returns dict with cues (final chain), pause cues and flags."""
    t0 = r["t0_end_of_speech_ms"]
    ts = r["t_send_ms"] if t_send is None else t_send
    audio = r.get("t_first_audio_ms") if t_audio == "orig" else t_audio
    out = {"final": [], "pause": [], "n_pauses": len(r["_gaps"])}
    if r["just_listen"] or t0 is None:
        return out
    starts_after = r["_starts_after_t0"]
    nxt_send = r["_next_send"]
    def stop_for(anchor_t):
        cands = []
        us = first_after(starts_after, anchor_t)
        if us is not None:
            cands.append((us, "user"))
        if audio is not None and audio > anchor_t:
            cands.append((audio, "audio"))
        if nxt_send is not None and nxt_send > anchor_t:
            cands.append((nxt_send, "user"))
        cands.append((anchor_t + MAX_WINDOW_MS, "none"))
        return min(cands, key=lambda c: (c[0], c[1] != "audio"))
    if pol.anchor == "a_eos":
        for k, g in enumerate(r["_gaps"]):
            rng = random.Random(f"{seed}-{idx}-p{k}")
            offs = chain_offsets(pol, rng)
            out["pause"] += play_chain(g["e"], offs, g["s_next"], "user", None)  # user resumed at s_next: that is the pause
        rng = random.Random(f"{seed}-{idx}-f")
        st, kind = stop_for(t0)
        out["final"] = play_chain(t0, chain_offsets(pol, rng), st, kind, audio)
    else:
        rng = random.Random(f"{seed}-{idx}-f")
        st, kind = stop_for(ts)
        out["final"] = play_chain(ts, chain_offsets(pol, rng), st, kind, audio)
    return out


def metrics(per_turn, rows_meta):
    """per_turn: list of (row, sim dict, t_audio_used). Aggregates for a policy."""
    n_cues, cut, near, pause_cues, n_pauses = [], 0, 0, 0, 0
    replied_zero, replied_n = 0, 0
    first_fb, longest = [], []
    jl_cues = 0
    for r, sm, audio, cues_override in per_turn:
        allc = sm["final"] + sm["pause"]
        if r["just_listen"]:
            jl_cues += len(allc)
            continue
        n_cues.append(len(allc))
        cut += sum(1 for c in allc if c["cut"])
        near += sum(1 for c in allc if c["near_audio"])
        pause_cues += len(sm["pause"])
        n_pauses += sm["n_pauses"]
        if r["usable"]:
            replied_n += 1
            replied_zero += (len(allc) == 0)
            t0 = r["t0_end_of_speech_ms"]
            fin = sorted(c["t"] for c in sm["final"] if c["t"] >= t0)
            durs = {c["t"]: c.get("dur", CUE_MS) for c in sm["final"]}
            first_fb.append(min(fin[0] if fin else 10**15, audio) - t0)
            last_end, worst = t0, 0
            for c in fin:
                if c >= audio:
                    break
                worst = max(worst, c - last_end)
                last_end = c + durs[c]
            worst = max(worst, audio - last_end)
            longest.append(worst)
    return {"turns": len(n_cues), "replied": replied_n,
            "pct_replied_zero_cues": round(100.0 * replied_zero / replied_n, 1) if replied_n else None,
            "cues_per_turn_median": pct(n_cues, 50), "cues_per_turn_p90": pct(n_cues, 90), "cues_per_turn_max": max(n_cues) if n_cues else 0,
            "total_cues": sum(n_cues),
            "first_feedback_median_ms": round(pct(first_fb, 50)), "first_feedback_p90_ms": round(pct(first_fb, 90)),
            "longest_silence_median_ms": round(pct(longest, 50)), "longest_silence_p90_ms": round(pct(longest, 90)),
            "cues_in_thinking_pauses": pause_cues, "pauses_total": n_pauses, "cues_cut_by_user": cut, "cues_ending_lt300_before_audio": near,
            "just_listen_cues": jl_cues}


def existing_cues_sim(r):
    """Existing feedback as fixed events (no cancellation rule: they really played)."""
    t0 = r["t0_end_of_speech_ms"]
    audio = r.get("t_first_audio_ms")
    starts = r["_starts_after_t0"]
    allc = []
    for q in r["_existing"]:
        if r["just_listen"]:
            continue
        us = first_after(starts, q["t"])
        cut = us is not None and 0 < us - q["t"] < q["dur"]
        near = audio is not None and 0 <= audio - (q["t"] + q["dur"]) < NEAR_AUDIO_MS
        allc.append({"t": q["t"], "dur": q["dur"], "cut": cut, "near_audio": near, "pause": q["pause"]})
    return {"final": [c for c in allc if not c["pause"]], "pause": [c for c in allc if c["pause"]], "n_pauses": len(r["_gaps"])}


def run_policy_set(rows, policies, seed, shifts=None):
    results = {}
    for pol in policies:
        per = []
        for idx, r in enumerate(rows):
            if shifts and id(r) in shifts:
                ts_, au_ = shifts[id(r)]
                sm = sim_turn(r, pol, seed, t_send=ts_, t_audio=au_, idx=idx)
                audio = au_
            else:
                sm = sim_turn(r, pol, seed, idx=idx)
                audio = r.get("t_first_audio_ms")
            per.append((r, sm, audio, None))
        results[pol.name] = metrics(per, None)
    return results


def eval_fixed(rows, kind, shifts=None):
    per = []
    for r in rows:
        if kind == "existing":
            sm = existing_cues_sim(r)
        else:
            sm = {"final": [], "pause": [], "n_pauses": len(r["_gaps"])}
        per.append((r, sm, r.get("t_first_audio_ms"), None))
    return metrics(per, None)


# ---------------------------------------------------------------- synthetic sanity
def synthetic(seed):
    def mk(name, t0, ts, audio, starts_after, gaps=None, nxt=None, usable=True):
        return {"name": name, "t0_end_of_speech_ms": t0, "t_send_ms": ts, "t_first_audio_ms": audio, "_starts_after_t0": starts_after,
                "_gaps": gaps or [], "_next_send": nxt, "just_listen": False, "usable": usable}
    turns = [
        mk("fast reply 800ms", 0, 400, 800, []),
        mk("slow reply 9s", 0, 600, 9000, []),
        mk("user resumes after 1.2s pause", 3000, 3800, 6000, [], gaps=[{"e": 0, "s_next": 1200, "gap": 1200, "old_target": 3000, "tcl": 600}]),
        mk("barge-in at 1.6s (no reply yet)", 0, 500, None, [1600], usable=False),
    ]
    jl = mk("just-listen slow", 0, 600, 9000, []); jl["just_listen"] = True
    turns.append(jl)
    pols = [Policy("a_eos", 700, "none"), Policy("b_send", 1000, "none"), Policy("a_eos", 1500, "slowing"), Policy("b_send", 700, "every3s")]
    lines = ["SYNTHETIC SANITY CHECK (times in ms from end of speech; cue length 250 ms)", ""]
    expect_ok = True
    for t in turns:
        lines.append(f"turn: {t['name']}  (send@{t['t_send_ms']}, audio@{t['t_first_audio_ms']}, user speech starts after: {t['_starts_after_t0']}, pauses: {[g['gap'] for g in t['_gaps']]})")
        for p in pols:
            sm = sim_turn(t, p, seed)
            f = [(round(c["t"]), "CUT" if c["cut"] else "", "near-audio" if c["near_audio"] else "") for c in sm["final"]]
            pz = [round(c["t"]) for c in sm["pause"]]
            lines.append(f"   {p.name:22s} cues after EOS: {f}  cues in thinking pause: {pz}")
    # explicit assertions
    A = lambda cond, msg: (lines.append(("PASS " if cond else "FAIL ") + msg), cond)[1]
    lines.append("")
    s = lambda t, p: sim_turn(t, p, seed)
    expect_ok &= A(len(s(turns[0], pols[0])["final"]) == 0, "fast reply: policy a/700 plays no cue (audio at 800 is within 250 ms of the 700 cue -> cancelled)")
    expect_ok &= A(len(s(turns[0], pols[1])["final"]) == 0, "fast reply: policy b/1000 plays no cue (reply before the cue is due)")
    expect_ok &= A(len(s(turns[1], pols[0])["final"]) == 1 and abs(s(turns[1], pols[0])["final"][0]["t"] - 700) < 1, "slow reply 9 s: a/700 plays exactly one cue at 700")
    expect_ok &= A(len(s(turns[1], pols[3])["final"]) >= 3, "slow reply 9 s: b/700 every 3 s keeps cueing (>=3 cues before 9 s)")
    expect_ok &= A([round(c["t"]) for c in s(turns[1], pols[2])["final"]] == [1500, 4500], "slow reply 9 s: slowing a/1500 plays cues at 1500 and 4500; the third (9000) is cancelled because audio starts at 9000")
    expect_ok &= A(len(s(turns[2], pols[0])["pause"]) == 1, "resume after 1.2 s: anchor-at-EOS a/700 plays 1 cue inside the thinking pause")
    expect_ok &= A(len(s(turns[2], pols[1])["pause"]) == 0, "resume after 1.2 s: anchor-at-send never cues in the pause")
    expect_ok &= A(len(s(turns[2], pols[2])["pause"]) == 0, "resume after 1.2 s: a/1500 plays no cue inside a 1.2 s pause")
    c = s(turns[3], pols[0])["final"]
    expect_ok &= A(len(c) == 1 and c[0]["t"] == 700 and not c[0]["cut"], "barge-in at 1.6 s: a/700 cue finished before the user spoke (not cut)")
    c = s(turns[3], Policy("b_send", 1000, "none"))["final"]
    expect_ok &= A(len(c) == 1 and c[0]["t"] == 1500 and c[0]["cut"], "barge-in at 1.6 s: b/1000 cue at 1500 is cut by the user at 1600 (cut flag set)")
    expect_ok &= A(len(s(turns[3], Policy("a_eos", 2000, "none"))["final"]) == 0, "barge-in at 1.6 s: a/2000 cue cancelled before it plays")
    expect_ok &= A(all(len(s(turns[4], p)["final"]) == 0 for p in pols), "just-listen turn: zero cues under every policy")
    lines.append("")
    lines.append("ALL SYNTHETIC CHECKS PASSED" if expect_ok else "SOME SYNTHETIC CHECKS FAILED")
    return "\n".join(lines), expect_ok


# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="/tmp/call-latency-bench")
    ap.add_argument("--out", default="/tmp/call-latency-bench/sim")
    ap.add_argument("--ttfa-ms", type=float, default=600)
    ap.add_argument("--seed", type=int, default=1234)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    rows = json.load(open(f"{a.base}/baseline_turns.json"))
    ctx = load_session_context(a.base, rows)
    attach_turn_structure(rows, ctx)
    usable = [r for r in rows if r["usable"]]
    out = {"params": {"ttfa_ms": a.ttfa_ms, "seed": a.seed, "cue_ms": CUE_MS, "label": "COUNTERFACTUAL: computed from logged timings, not run"}}

    # ---- Part A
    out["A_hold_model_check_ms"] = model_check(rows)
    out["A_baseline"] = {g: summ([r["total_ms"] for r in usable if g == "all" or r["device"] == g]) for g in ("phone", "desktop", "all")}
    launch = [r for r in usable if r.get("stages_ms", {}).get("g3_model_start_to_first_delta") is not None]
    out["A_model_floor"] = {"turns_with_model_time": len(launch), "usable_total": len(usable),
                            "model_ms": summ([r["stages_ms"]["g3_model_start_to_first_delta"] for r in launch]),
                            "median_share_of_total_pct": round(100 * pct([r["stages_ms"]["g3_model_start_to_first_delta"] / r["total_ms"] for r in launch], 50), 1),
                            "aggregate_share_of_total_pct": round(100 * sum(r["stages_ms"]["g3_model_start_to_first_delta"] for r in launch) / sum(r["total_ms"] for r in launch), 1)}
    out["A"] = part_a(usable, a.ttfa_ms)
    out["A_harm"] = harm_counts(rows)

    # ---- Part B
    bset = [r for r in rows if r.get("t0_end_of_speech_ms") is not None and (r["_ctx"]["has_client_events"])]
    out["B_scope"] = {"rows_total": len(rows), "rows_simulated": len(bset), "rows_excluded_no_client_events": sum(1 for r in rows if not r["_ctx"]["has_client_events"]),
                      "just_listen_rows": sum(1 for r in bset if r["just_listen"]), "no_audible_reply_rows": sum(1 for r in bset if not r.get("t_first_audio_ms")),
                      "rows_with_pauses": sum(1 for r in bset if r["_gaps"]), "pauses_total": sum(len(r["_gaps"]) for r in bset)}
    pols = [Policy(an, d, rp) for an in ("a_eos", "b_send") for d in (700, 1000, 1500, 2000, 2500) for rp in ("none", "every3s", "slowing")]
    out["B"] = run_policy_set(bset, pols, a.seed)
    out["B_existing"] = eval_fixed(bset, "existing")
    out["B_silence"] = eval_fixed(bset, "silence")
    # counterfactual timeline E1+E4+E5
    opts = {"e1": True, "e4": True, "e5": True}
    shifts = {}
    for r in bset:
        if r.get("t_first_audio_ms") and r["usable"]:
            sv = savings(r, opts, a.ttfa_ms)
            shifts[id(r)] = (r["t_send_ms"] - sv["send_shift"], r["t_first_audio_ms"] - sv["total"])
        else:
            sv = savings(r, opts, a.ttfa_ms)
            shifts[id(r)] = (r["t_send_ms"] - sv["send_shift"], r.get("t_first_audio_ms"))
    out["B_cf_silence"] = metrics([(r, {"final": [], "pause": [], "n_pauses": len(r["_gaps"])}, shifts[id(r)][1], None) for r in bset], None)
    # best-3 selection (explicit rule): eligible = at most 2 cues in thinking pauses AND cut-by-user + ending-<300ms-before-audio
    # <= 5% of simulated turns; rank by median then p90 longest silent stretch before reply audio.
    def harm(m):
        return m["cues_cut_by_user"] + m["cues_ending_lt300_before_audio"]
    lim = 0.05 * len(bset)
    ok = [(k, m) for k, m in out["B"].items() if m["cues_in_thinking_pauses"] <= 2 and harm(m) <= lim]
    best = sorted(ok, key=lambda kv: (kv[1]["longest_silence_median_ms"], kv[1]["longest_silence_p90_ms"]))[:3]
    out["B_best3"] = [k for k, _ in best]
    out["B_best3_rule"] = "pause cues<=2 and (cut+near-audio)<=5% of turns, rank by median then p90 longest silence"
    pmap = {p.name: p for p in pols}
    out["B_best3_on_E1_E4_E5"] = run_policy_set(bset, [pmap[k] for k in out["B_best3"]], a.seed, shifts)

    syn, syn_ok = synthetic(a.seed)
    open(f"{a.out}/synthetic.txt", "w").write(syn + "\n")
    out["synthetic_ok"] = syn_ok
    json.dump(out, open(f"{a.out}/sim_results.json", "w"), indent=1)

    # ---- readable summary (no transcript text anywhere)
    L = []
    L.append("PART A (COUNTERFACTUAL, computed not run). usable turns: %d (phone %d, desktop %d). baseline total median/p75/p90: %s" % (
        len(usable), sum(r["device"] == "phone" for r in usable), sum(r["device"] == "desktop" for r in usable), out["A_baseline"]["all"]))
    L.append("model floor: %s" % out["A_model_floor"])
    L.append("hold-model check |obs-pred| ms: %s" % out["A_hold_model_check_ms"])
    for name, e in out["A"].items():
        for g in ("phone", "desktop", "all"):
            x = e[g]
            L.append(f"{name:48s} {g:7s} affected {x['n_affected']:3d}/{x['n_usable']:3d}  new_total(affected) med/p75/p90 {x['new_total_affected'].get('median')}/{x['new_total_affected'].get('p75')}/{x['new_total_affected'].get('p90')}  med saving(affected) {x['median_saving_affected']}  | all-turn new med/p90 {x['new_total_all_turns']['median']}/{x['new_total_all_turns']['p90']} (base {x['baseline_total_all_turns']['median']}/{x['baseline_total_all_turns']['p90']})")
    L.append("")
    L.append("HARM (resumptions a shorter hold would have cut off)")
    for k, v in out["A_harm"].items():
        L.append(f"{k:40s} {v}")
    L.append("")
    L.append("PART B scope: %s" % out["B_scope"])
    keys = ["pct_replied_zero_cues", "cues_per_turn_median", "cues_per_turn_p90", "cues_per_turn_max", "first_feedback_median_ms", "first_feedback_p90_ms", "longest_silence_median_ms", "longest_silence_p90_ms", "cues_in_thinking_pauses", "cues_cut_by_user", "cues_ending_lt300_before_audio", "just_listen_cues", "total_cues"]
    L.append("policy | " + " | ".join(keys))
    for k, m in list(out["B"].items()) + [("EXISTING", out["B_existing"]), ("SILENCE", out["B_silence"])]:
        L.append(f"{k} | " + " | ".join(str(m[x]) for x in keys))
    L.append("")
    L.append("best3 (harm-first among policies that cut silent stretches): %s" % out["B_best3"])
    for k, m in out["B_best3_on_E1_E4_E5"].items():
        L.append(f"  on E1+E4+E5 timeline {k} | " + " | ".join(str(m[x]) for x in keys))
    L.append("  silence on E1+E4+E5 timeline | " + " | ".join(str(out["B_cf_silence"][x]) for x in keys))
    L.append("")
    L.append("synthetic checks passed: %s" % syn_ok)
    open(f"{a.out}/summary.txt", "w").write("\n".join(L) + "\n")
    print("\n".join(L))


if __name__ == "__main__":
    main()
