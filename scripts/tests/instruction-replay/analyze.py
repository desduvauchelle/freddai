#!/usr/bin/env python3
"""Summarise one or more results.json files: auto metrics per run plus verbatim messages for manual judging."""
import json, re, sys, glob, statistics
STOP = set("the a an and or to of in on for is are was be it this that i you your my me we with as at by from not do does can will just so then there here have has had but if".split())
def toks(s): return [w for w in re.findall(r"[a-z']+", s.lower()) if w not in STOP and len(w) > 2]
UTT = "use the ones i have approved in the buckets list of all the examples we did for queuing or steering decisions"
def overlap(msg, ref):
    m, r = toks(re.sub(r"<[^>]+>", " ", msg)), set(toks(ref))
    return round(sum(w in r for w in m) / len(m), 2) if m else 0.0   # share of the message's content words lifted from the request
FR = set("le la les un une des est sont fichiers fichier il y a dans ce cette ces de du et je ne pas ici qui semblent notes".split())
def metrics(rec, files):
    out = []
    for t in rec["turns"]:
        msgs = t["messages"]; allt = "\n".join(m["text"] for m in msgs)
        out.append(dict(commentary=sum(m["phase"] == "commentary" for m in msgs), spoken=len(re.findall(r"<spoken>", allt)),
                        overlap=max([overlap(m["text"], UTT) for m in msgs] or [0]), final=t["final"], msgs=[(m["phase"], m["text"]) for m in msgs],
                        tools=len(t["tools"]), steered=t["steered"], retries=len(t.get("retries", []))))
    return out
if __name__ == "__main__":
    runs = []
    for f in sys.argv[1:]:
        d = json.load(open(f)); files = d["files"]; runs += [(r, metrics(r, files)) for r in d["results"]]
    for case in sorted({r["case"] for r, _ in runs}):
        for arm in ("old", "new"):
            rs = [(r, m) for r, m in runs if r["case"] == case and r["arm"] == arm]
            errs = [r["error"] for r, _ in rs if r["error"]]
            ok = [(r, m) for r, m in rs if not r["error"]]
            avg = lambda k: round(statistics.mean(sum(x[k] for x in m) for _, m in ok), 2) if ok else None
            print(f"\n=== {case} {arm} n={len(rs)} errors={len(errs)} commentary_avg={avg('commentary')} spoken_avg={avg('spoken')} overlap_max_avg={avg('overlap')}")
            for e in errs: print("  ERROR", e[:200])
            for r, m in rs:
                for ti, x in enumerate(m):
                    print(f"  #{r['rep']} turn{ti+1} tools={x['tools']} steer={x['steered']} retries={x['retries']} overlap={x['overlap']}")
                    for ph, tx in x["msgs"]: print(f"     [{ph}] {tx[:600]!r}")
