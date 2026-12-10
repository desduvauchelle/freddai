#!/usr/bin/env python3
"""Model-level experiments (no playback): seams (A/B), short chunks (B-iii), consistency (C), intervals + parallel (D), joins A/B wavs (E).
  <venv>/bin/python lab.py <seams|short|consist|interval|par_seq|par_threads|par_procs|ab> [--n ...]
Outputs: OUT/lab_<name>.json plus wavs under OUT/<name>/.  Transcription via the scratch stt-venv (mlx-whisper, cached large-v3-turbo)."""
import argparse
import json
import os
import statistics as st
import subprocess
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *  # noqa

SENTS = [
    "I checked your calendar and you have two meetings tomorrow morning.",
    "The first one is at nine with the design team, and the second is at eleven with the finance lead.",
    "After that your afternoon is completely free, so you could finally get some focused work done.",
    "I looked through the report you sent last night, and the short version is that the numbers are healthier than you feared.",
    "Revenue grew steadily across every quarter, although most of the growth came from existing customers rather than new ones.",
    "There are two things I would raise with the team before the board meeting, starting with the churn figure.",
    "If you like, I can draft a one page summary that covers both points in plain language.",
    "Okay, let me take a look at that for you and see what is going on with the build.",
    "The new pricing page is live, but the old plan names still show up inside the app.",
    "I could not find that file, so I searched the whole project and found three similar ones.",
]
NOBOUND = [
    "Please send the quarterly report to the whole finance team before Friday afternoon.",
    "The meeting room on the third floor has been booked for the entire week.",
    "Everything inside the shared folder was copied over to the new server yesterday evening.",
]
SHORT_PHRASES = ["Sure.", "Okay.", "Yes.", "Right,", "Well,", "Okay, so", "Let me", "Hmm, okay.", "One moment.", "I checked",
                 "I checked your calendar", "Here are the", "and you have", "Let me take"]


def save(name, obj):
    os.makedirs(OUT, exist_ok=True)
    p = os.path.join(OUT, f"lab_{name}.json")
    with open(p, "w") as f:
        json.dump(obj, f, indent=1, default=lambda o: o.tolist() if hasattr(o, "tolist") else str(o))
    print("wrote", p)


def voiced_part(a):
    lead, tail, vo = silence_edges(a)
    s = int(lead / 1000 * SR)
    e = len(a) - int(tail / 1000 * SR)
    return a[s:max(e, s + 1)]


def edge_stats(a, text):
    lead, tail, vo = silence_edges(a)
    return {"lead_ms": lead, "tail_ms": tail, "voiced_ms": vo, "dur_ms": len(a) / SR * 1000,
            "cps": len(text) / (vo / 1000) if vo else None, "wps": len(text.split()) / (vo / 1000) if vo else None}


def cut_for(sent, n, force=False):
    w = sent.split()
    k, how = cut_clause(w, n, 12 if not force else n)
    if force:
        k, how = n, "forced"
    if k is None:
        return None
    return " ".join(w[:k]), " ".join(w[k:]), how, k


# ------------------------------------------------------------------------------------------------
def cmd_seams(g, a):
    d = os.path.join(OUT, "seams")
    items = [("nat", i, s) for i, s in enumerate(SENTS)] + [("nob", i, s) for i, s in enumerate(NOBOUND)]
    rows, files = [], []
    for kind, i, s in items:
        sid = f"{kind}{i}"
        whole = g.gen(s, 1.0)
        wp = os.path.join(d, f"{sid}_whole.wav")
        write_wav(wp, whole["audio"])
        row = {"sid": sid, "text": s, "whole": {**edge_stats(whole["audio"], s), "ttfa_ms": whole["ttfa_ms"], "gen_ms": whole["gen_ms"], "rtf": whole["rtf"]},
               "variants": {}}
        files.append((sid, "whole", wp, s))
        for n in (3, 5, 8):
            c = cut_for(s, n, force=(kind == "nob"))
            if c is None:
                row["variants"][f"N{n}"] = {"skipped": "no boundary within 12 words and sentence not longer; whole sentence"}
                continue
            t0, t1, how, k = c
            g0 = g.gen(t0, 1.0)
            g1 = g.gen(t1, 1.0)
            a0, a1 = g0["audio"], g1["audio"]
            joined = np.concatenate([a0, silence(150), a1])  # exactly what the helper plays today (150 ms pause)
            jp = os.path.join(d, f"{sid}_N{n}_joined.wav")
            write_wav(jp, joined)
            write_wav(os.path.join(d, f"{sid}_N{n}_c0.wav"), a0)
            write_wav(os.path.join(d, f"{sid}_N{n}_c1.wav"), a1)
            files.append((sid, f"N{n}", jp, s))
            e0, e1 = edge_stats(a0, t0), edge_stats(a1, t1)
            v0, v1 = voiced_part(a0), voiced_part(a1)
            w = int(0.2 * SR)
            f_end, f_start = f0_median(v0[-w:]), f0_median(v1[:w])
            row["variants"][f"N{n}"] = {
                "how": how, "words0": k, "chunk0": t0, "chunk1": t1, "c0": e0, "c1": e1,
                "ttfa0_ms": g0["ttfa_ms"], "gen0_ms": g0["gen_ms"], "gen1_ms": g1["gen_ms"], "ttfa1_ms": g1["ttfa_ms"],
                "rms_jump_db": db_rms(v1[:w]) - db_rms(v0[-w:]), "f0_end_hz": f_end, "f0_start_hz": f_start,
                "f0_jump_st": semitones(f_end, f_start), "f0_whole_hz": f0_median(voiced_part(whole["audio"])),
                "rate_ratio_c0_vs_whole": (e0["cps"] / row["whole"]["cps"]) if e0["cps"] and row["whole"]["cps"] else None,
                "rate_ratio_c1_vs_whole": (e1["cps"] / row["whole"]["cps"]) if e1["cps"] and row["whole"]["cps"] else None,
                "dur_joined_vs_whole": len(joined) / len(whole["audio"]),
            }
        # natural frame-to-frame variation inside the whole rendering as a yardstick for the jumps
        v = voiced_part(whole["audio"])
        wl = int(0.2 * SR)
        rms_d, f_d = [], []
        for j in range(0, len(v) - 2 * wl, wl):
            rms_d.append(abs(db_rms(v[j + wl:j + 2 * wl]) - db_rms(v[j:j + wl])))
            fa, fb = f0_median(v[j:j + wl]), f0_median(v[j + wl:j + 2 * wl])
            if not (np.isnan(fa) or np.isnan(fb)):
                f_d.append(abs(semitones(fa, fb)))
        row["whole_ref_median_abs_rms_step_db"] = float(np.median(rms_d)) if rms_d else None
        row["whole_ref_median_abs_f0_step_st"] = float(np.median(f_d)) if f_d else None
        rows.append(row)
        print(sid, {k: (round(v_.get("rms_jump_db", 0), 1), round(v_.get("f0_jump_st", float("nan")), 1)) for k, v_ in row["variants"].items() if "c0" in v_}, flush=True)
    # transcription
    tr = transcribe([f[2] for f in files])
    by = {r["sid"]: r for r in rows}
    for sid, var, p, s in files:
        hyp = tr[p]
        wr, e, n, ops = wer(s, hyp)
        rec = {"hyp": hyp, "wer": wr, "errors": e, "ref_words": n}
        if var != "whole":
            k = by[sid]["variants"][var]["words0"]
            win = [o for o in ops if o[0] != "ok" and o[1] is not None and k - 3 <= o[1] <= k + 1]
            rec["join_window_errors"] = [[o[0], o[2], o[3]] for o in win]
            rec["join_missing"] = sum(1 for o in win if o[0] == "del")
            rec["join_repeated_or_inserted"] = sum(1 for o in win if o[0] == "ins")
            rec["ops_bad"] = [[o[0], o[1], o[2], o[3]] for o in ops if o[0] != "ok"]
            by[sid]["variants"][var]["stt"] = rec
        else:
            by[sid]["whole"]["stt"] = rec
    save("seams", rows)
    return rows


def cmd_short(g, a):
    d = os.path.join(OUT, "short")
    rows, files = [], []
    for rep in range(2):
        for i, ph in enumerate(SHORT_PHRASES):
            r = g.gen(ph, 1.0)
            p = os.path.join(d, f"p{i}_r{rep}.wav")
            write_wav(p, r["audio"])
            e = edge_stats(r["audio"], ph)
            nw = len(ph.split())
            rows.append({"text": ph, "words": nw, "rep": rep, "path": p, **e, "ttfa_ms": r["ttfa_ms"], "gen_ms": r["gen_ms"], "rtf": r["rtf"],
                         "voiced_ms_per_word": e["voiced_ms"] / nw})
            files.append(p)
        print("rep", rep, "done", flush=True)
    tr = transcribe(files)
    for row in rows:
        hyp = tr[row["path"]]
        wr, e, n, ops = wer(row["text"], hyp)
        row.update({"hyp": hyp, "wer": wr, "extra_words": sum(1 for o in ops if o[0] == "ins"), "missing_words": sum(1 for o in ops if o[0] == "del"),
                    "wrong_words": sum(1 for o in ops if o[0] == "sub")})
    save("short", rows)
    return rows


def cmd_consist(g, a):
    d = os.path.join(OUT, "consist")
    cfgs = {"default": {}, "seed42": {"seed": 42}, "T0.6": {"temperature": 0.6}, "T0.3": {"temperature": 0.3}, "T0.6+seed": {"temperature": 0.6, "seed": 42}}
    rows, files = [], []
    same = SENTS[0]
    for cname, kw in cfgs.items():
        for k in range(5):
            kk = dict(kw)
            if "seed" in kk:
                pass  # fixed seed, same sentence: expect identical output (determinism check)
            r = g.gen(same, 1.0, kk.get("seed"), kk.get("temperature"))
            p = os.path.join(d, f"same_{cname}_{k}.wav")
            write_wav(p, r["audio"])
            e = edge_stats(r["audio"], same)
            v = voiced_part(r["audio"])
            rows.append({"cfg": cname, "kind": "same", "k": k, "text": same, "path": p, "voiced_ms": e["voiced_ms"], "cps": e["cps"], "f0": f0_median(v), "rms_db": db_rms(v),
                         "dur_ms": e["dur_ms"], "rtf": r["rtf"]})
            files.append(p)
        for k, s in enumerate(SENTS[:8]):  # cross-chunk: different sentences, same settings
            kk = dict(kw)
            r = g.gen(s, 1.0, kk.get("seed"), kk.get("temperature"))
            p = os.path.join(d, f"cross_{cname}_{k}.wav")
            write_wav(p, r["audio"])
            e = edge_stats(r["audio"], s)
            v = voiced_part(r["audio"])
            rows.append({"cfg": cname, "kind": "cross", "k": k, "text": s, "path": p, "voiced_ms": e["voiced_ms"], "cps": e["cps"], "f0": f0_median(v), "rms_db": db_rms(v),
                         "dur_ms": e["dur_ms"], "rtf": r["rtf"]})
            files.append(p)
        print(cname, "done", flush=True)
    tr = transcribe(files)
    for row in rows:
        row["hyp"] = tr[row["path"]]
        row["wer"] = wer(row["text"], row["hyp"])[0]
    summ = {}
    for cname in cfgs:
        for kind in ("same", "cross"):
            rr = [r for r in rows if r["cfg"] == cname and r["kind"] == kind]
            def sd(key):
                xs = [r[key] for r in rr if r[key] is not None and not np.isnan(r[key])]
                return float(np.std(xs)) if len(xs) > 1 else None
            summ[f"{cname}/{kind}"] = {"n": len(rr), "cps_mean": float(np.mean([r["cps"] for r in rr])), "cps_sd": sd("cps"),
                                       "cps_cv_pct": float(np.std([r["cps"] for r in rr]) / np.mean([r["cps"] for r in rr]) * 100),
                                       "f0_mean": float(np.nanmean([r["f0"] for r in rr])), "f0_sd_hz": sd("f0"), "rms_sd_db": sd("rms_db"),
                                       "wer_mean": float(np.mean([r["wer"] for r in rr]))}
    save("consist", {"rows": rows, "summary": summ})
    return summ


def cmd_interval(g, a):
    """D: streaming_interval vs ttfa/RTF. Interleaved (rep outer, interval inner) so load drift hits every interval equally."""
    rows = []
    texts = [SENTS[0], SENTS[3], SENTS[4]]
    itvs = (0.32, 0.5, 1.0, 2.0, None)
    for rep in range(5):
        for t in texts:
            for itv in itvs:
                r = g.gen(t, itv)
                rows.append({"interval": itv, "rep": rep, "chars": len(t), "ttfa_ms": r["ttfa_ms"], "gen_ms": r["gen_ms"], "audio_ms": r["audio_ms"], "rtf": r["rtf"], "pieces": len(r["pieces"]), "uptime": os.getloadavg()[0]})
    for itv in itvs:
        rr = [x for x in rows if x["interval"] == itv]
        print(itv, "ttfa", med_rng([x["ttfa_ms"] for x in rr]), "rtf", med_rng([x["rtf"] for x in rr], 3), "gen_ms", med_rng([x["gen_ms"] for x in rr]), flush=True)
    save("interval", rows)
    return rows


LONGS = [s for s in speakable_sentences(REPLIES["LONG"])]


def cmd_par_seq(g, a):
    """D1: one warm worker, chunks sequential. Also records peak memory."""
    g.peak_mb(True)
    rows = []
    t0 = time.monotonic()
    for i, s in enumerate(LONGS):
        ts = time.monotonic()
        r = g.gen(s, 1.0)
        rows.append({"i": i, "chars": len(s), "start_ms": (ts - t0) * 1000, "lat_ms": (time.monotonic() - ts) * 1000, "audio_ms": r["audio_ms"], "ttfa_ms": r["ttfa_ms"], "rtf": r["rtf"]})
    wall = (time.monotonic() - t0) * 1000
    res = {"mode": "sequential", "wall_ms": wall, "audio_ms": sum(r["audio_ms"] for r in rows), "throughput_x": sum(r["audio_ms"] for r in rows) / wall,
           "peak_mlx_mb": g.peak_mb(), "rss_mb": __import__("gen").rss_mb(), "rows": rows}
    print({k: v for k, v in res.items() if k != "rows"})
    save("par_seq", res)
    return res


def cmd_par_threads(g, a):
    """D2: two threads, one model, greedy (temperature 0) so correctness can be compared against a sequential greedy reference."""
    ref = [g.gen(s, 1.0, temperature=0.0)["audio"] for s in LONGS[:4]]
    out = [None] * 4
    errs = []
    lat = [None] * 4
    t0 = time.monotonic()
    g.peak_mb(True)

    def work(idx):
        try:
            for i in idx:
                ts = time.monotonic()
                out[i] = g.gen(LONGS[i], 1.0, temperature=0.0)
                lat[i] = (time.monotonic() - ts) * 1000
        except BaseException as e:  # noqa
            errs.append(f"{type(e).__name__}: {e}")
    th = [threading.Thread(target=work, args=([0, 2],)), threading.Thread(target=work, args=([1, 3],))]
    for t in th:
        t.start()
    for t in th:
        t.join(300)
    wall = (time.monotonic() - t0) * 1000
    cmp = []
    for i in range(4):
        if out[i] is None:
            cmp.append({"i": i, "result": "none"})
            continue
        x, y = out[i]["audio"], ref[i]
        n = min(len(x), len(y))
        cmp.append({"i": i, "len_threads": len(x), "len_ref": len(y), "max_abs_diff": float(np.max(np.abs(x[:n] - y[:n]))) if n else None, "identical": bool(len(x) == len(y) and np.allclose(x, y, atol=1e-4)), "lat_ms": lat[i]})
    res = {"mode": "two_threads_one_model", "wall_ms": wall, "errors": errs, "compare_vs_sequential_greedy": cmp,
           "audio_ms": sum(o["audio_ms"] for o in out if o), "peak_mlx_mb": g.peak_mb(), "rss_mb": __import__("gen").rss_mb()}
    print(res)
    save("par_threads", res)
    return res


def cmd_par_procs(g_unused, a):
    """D3: two worker processes, alternate chunks, concurrent; vs one worker process (same harness)."""
    wp = os.path.join(HERE, "worker.py")

    def spawn():
        p = subprocess.Popen([VENV_PY, wp], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env={**os.environ, "HF_HUB_OFFLINE": "1"})
        while True:
            l = p.stdout.readline()
            if not l:
                raise RuntimeError("worker died")
            if l.startswith(b"{"):
                return p, json.loads(l)

    def run(n_workers):
        ws = [spawn() for _ in range(n_workers)]
        idle_rss = [w[1]["rss_mb"] for w in ws]
        res = []

        def drive(wi, idxs):
            p = ws[wi][0]
            for i in idxs:
                p.stdin.write((json.dumps({"id": i, "text": LONGS[i % len(LONGS)], "interval": 1.0}) + "\n").encode())
                p.stdin.flush()
                while True:
                    l = p.stdout.readline()
                    if l.startswith(b"{"):
                        res.append(json.loads(l))
                        break
        ids = list(range(6))
        t0 = time.time() * 1000
        th = [threading.Thread(target=drive, args=(k, ids[k::n_workers])) for k in range(n_workers)]
        for t in th:
            t.start()
        for t in th:
            t.join(600)
        wall = time.time() * 1000 - t0
        peak = [r["peak_mb"] for r in res]
        rss = [r["rss_mb"] for r in res]
        for p, _ in ws:
            p.kill()
        return {"workers": n_workers, "wall_ms": wall, "audio_ms": sum(r["audio_ms"] for r in res), "throughput_x": sum(r["audio_ms"] for r in res) / wall,
                "chunk_lat_ms_median": st.median(r["end_ts"] - r["start_ts"] for r in res), "chunk_rtf_median": st.median(r["rtf"] for r in res),
                "ttfa_ms_median": st.median(r["ttfa_ms"] for r in res), "peak_mlx_mb_per_proc_max": max(peak), "rss_mb_per_proc_max": max(rss), "idle_rss_mb": idle_rss,
                "total_rss_mb_est": sum(max(rss) for _ in range(n_workers)), "uptime": uptime()}
    out = [run(1), run(2), run(1)]
    for o in out:
        print(o)
    save("par_procs", out)
    return out


def cmd_ab(g, a):
    """E: A/B wavs of MEDIUM and LONG: today's joins (raw chunk audio + 150 ms) vs trimmed + controlled pauses + fades; plus join silence stats."""
    d = os.path.join(OUT, "ab")
    pauses = {"clause": 75, "sentence": 300, "paragraph": 500, "item": 450}
    stats, files = [], []
    for name in ("MEDIUM", "LONG", "LIST"):
        ch = Chunker()
        cs = ch.push(REPLIES[name], True)
        auds = []
        for text, join, kind in cs:
            r = g.gen(text, 1.0)
            auds.append((text, join, r["audio"]))
            e = edge_stats(r["audio"], text)
            stats.append({"reply": name, "text": text, "join": join, "lead_ms": e["lead_ms"], "tail_ms": e["tail_ms"], "dur_ms": e["dur_ms"]})
        cur = []
        for i, (t, j, au) in enumerate(auds):
            if i:
                cur.append(silence(150))
            cur.append(au)
        new = []
        for i, (t, j, au) in enumerate(auds):
            if i:
                new.append(silence(pauses.get(j, 300)))
            new.append(fade(trim_silence(au, 15, 40), 8))
        pa, pb = os.path.join(d, f"{name}_A_current.wav"), os.path.join(d, f"{name}_B_trimmed_pauses.wav")
        write_wav(pa, np.concatenate(cur))
        write_wav(pb, np.concatenate(new))
        files += [(name, "A", pa, " ".join(t for t, _, _ in auds)), (name, "B", pb, " ".join(t for t, _, _ in auds))]
        print(name, "A", round(sum(len(x) for x in cur) / SR, 2), "s  B", round(sum(len(x) for x in new) / SR, 2), "s", flush=True)
    tr = transcribe([f[2] for f in files])
    res = []
    for name, v, p, ref in files:
        wr, e, n, ops = wer(ref, tr[p])
        res.append({"reply": name, "variant": v, "path": p, "wer": wr, "errors": e, "hyp": tr[p], "dur_s": len(read_wav(p)[0]) / SR})
    lead = [s["lead_ms"] for s in stats]
    tail = [s["tail_ms"] for s in stats]
    summ = {"n_chunks": len(stats), "lead_ms": [min(lead), float(np.median(lead)), max(lead)], "tail_ms": [min(tail), float(np.median(tail)), max(tail)]}
    print(summ)
    save("ab", {"chunks": stats, "summary": summ, "stt": res})


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd")
    a = ap.parse_args()
    fn = globals()["cmd_" + a.cmd]
    g = None if a.cmd == "par_procs" else __import__("gen").Gen()
    print("uptime:", uptime(), flush=True)
    fn(g, a)
