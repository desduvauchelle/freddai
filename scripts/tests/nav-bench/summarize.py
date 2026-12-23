#!/usr/bin/env python3
"""Joins the UI test's steps.jsonl with the app's diag log (nav_timing / fetch_timing lines) into timings.jsonl + summary.md."""
import argparse, json, re, os, sys

p = argparse.ArgumentParser()
p.add_argument("out"); p.add_argument("--device"); p.add_argument("--ios"); p.add_argument("--kind"); p.add_argument("--profile")
p.add_argument("--latency"); p.add_argument("--shape", default="0"); p.add_argument("--scenario", default=""); p.add_argument("--sha"); p.add_argument("--dirty"); p.add_argument("--label"); p.add_argument("--xcodebuild-exit")
a = p.parse_args()
out = a.out

steps, markers = [], []
try:
    for line in open(os.path.join(out, "steps.jsonl")):
        line = line.strip()
        if not line: continue
        o = json.loads(line)
        (steps if "step" in o else markers).append(o)
except FileNotFoundError:
    pass

events = []  # (t_log_ms, parsed)
rx = re.compile(r"t=(\d+)\s.*?ev=(nav_timing|fetch_timing|transcript_state)\s(\{.*\})")
raw_lines = []
import glob
seen = set()
def all_lines():
    for fn in sorted(glob.glob(os.path.join(out, "diag-*.log"))) + [os.path.join(out, "diag.log")]:
        for line in open(fn, errors="replace"): yield line
for line in all_lines():
    m = rx.search(line)
    if not m: continue
    if line in seen: continue
    seen.add(line)
    try: ev = json.loads(m.group(3))
    except Exception: continue
    t = int(m.group(1))
    events.append((t, ev)); raw_lines.append({"t_log": t, **ev})
with open(os.path.join(out, "timings.jsonl"), "w") as f:
    for r in raw_lines: f.write(json.dumps(r) + "\n")

rows = []
for i, s in enumerate(steps):
    t0 = s["t_start"]; t1 = steps[i + 1]["t_start"] if i + 1 < len(steps) else t0 + 120000
    # include the earlier part of the window by 150 ms: the first events of a step can be logged just before the test's own t_start stamp
    win = [(t, e) for t, e in events if t0 - 150 <= t < t1]
    navs = [e for t, e in win if e.get("ev") == "nav_timing"]
    fetches = [e for t, e in win if e.get("ev") == "fetch_timing" and e.get("name") == "companion_snapshot"]
    other_f = [e for t, e in win if e.get("ev") == "fetch_timing" and e.get("name") != "companion_snapshot"]
    contents = [e for e in navs if e.get("state") == "content"]
    loadings = [e for e in navs if e.get("state") in ("loading", "offline")]
    c = contents[0] if contents else None
    rows.append({
        "step": s["step"], "state_300": s["state_at_300ms"].replace("|", "/"), "ui_ms": s.get("ui_ms_to_content"), "retries": s.get("tap_retries", 0), "reached": s.get("content_reached"),
        "nav_ms": c["ms"] if c else None, "nav_surface": f'{c["surface"]}' + (f' ({c.get("source")})' if c and c.get("source") else "") if c else None,
        "nav_first_state": ", ".join(f'{e["state"]}@{e["ms"]}ms' for e in navs if e.get("surface") == (c or {}).get("surface")) if navs else "",
        "n_fetch": len(fetches), "fetch_ms": sum(e.get("ms", 0) for e in fetches),
        "fetch_detail": ", ".join(f'{e.get("ms")}ms' + ("" if e.get("ok", True) else " FAIL") for e in fetches),
        "n_other_fetch": len(other_f),
        "shot": f'{s["step"]}-300ms.png',
    })

def cell(v): return "n/a" if v is None else str(v)
md = []
md.append(f"# Navigation benchmark: {a.label} / {a.kind} / {a.profile}\n")
md.append(f"- Device: {a.device} ({a.ios}); fixture (REAL_SHAPE={a.shape}, SCENARIO={a.scenario or 'none'}), VITE_COMPANION_FIXTURE_LATENCY={a.latency} ms")
md.append(f"- Baseline state: git HEAD `{a.sha}`, `git status --short | wc -l` = {a.dirty} (the fixture app bakes in the working tree of packages/app at build time)")
md.append(f"- xcodebuild test exit: {a.xcodebuild_exit}; nav_timing/fetch_timing lines found in diag.log: {len(raw_lines)}")
if not raw_lines:
    md.append("- WARNING: no nav_timing / fetch_timing lines reached commander-diag.log, so the JS-side columns are empty (see oslog.txt)")
md.append("")
md.append("Columns: *state at ~300 ms* = what an XCUI query right after the ~300 ms screenshot saw in the conversation area (screenshots/<step>-300ms.png is the proof). *UI ms* = wall clock from the end of the tap/launch action until the UI test saw content (polled, +-150 ms). *nav ms* = JS `nav_timing` content event (from navStart). *snapshot fetches* = `fetch_timing` companion_snapshot events logged between this step's start and the next step's start (count, summed ms; they overlap, so the sum can exceed the step).\n")
md.append("| step | state at ~300 ms | UI ms to content | nav_timing ms to content (surface) | nav states seen | companion_snapshot fetches (n, total ms) | fetch ms each |")
md.append("|---|---|---|---|---|---|---|")
for r in rows:
    md.append(f'| {r["step"]}{" (tap retried x%d)" % r["retries"] if r["retries"] else ""} | {r["state_300"]} | {cell(r["ui_ms"]) if r["reached"] else "NOT REACHED"} | {cell(r["nav_ms"])} {("(" + r["nav_surface"] + ")") if r["nav_surface"] else ""} | {r["nav_first_state"]} | {r["n_fetch"]}, {r["fetch_ms"]} | {r["fetch_detail"]} |')
md.append("")
md.append("## Markers")
for m in markers:
    md.append(f"- {json.dumps({k: v for k, v in m.items()})}")
open(os.path.join(out, "summary.md"), "w").write("\n".join(md) + "\n")
print(f"summary: {out}/summary.md ({len(steps)} steps, {len(raw_lines)} timing lines)")
