#!/usr/bin/env python3
"""Live before/after replay of Master Chief instruction adherence against `codex app-server`.

OLD arm = what the incident turn sent (no developerInstructions, old voice suffix, old recall wording).
NEW arm = the fix (developerInstructions with standing section, new voice suffix, preferences moved under their own heading).
Skills are omitted in both arms. No MCP servers/Freddai tools are reachable (empty config.toml). See README.md.
"""
import argparse, json, os, re, shutil, subprocess, sys, threading, time, queue, tempfile
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
ACCOUNT = os.path.expanduser("~/Library/Application Support/com.freddai.desktop/accounts/dbe8829f-5d27-4ac5-91a7-f9e002e0c08b")
ROLLOUT = os.path.join(ACCOUNT, "sessions/2026/12/16/rollout-2026-12-16T20-33-09-01a28246-8433-77f1-bfdc-bdea9f608e3f.jsonl")
MODEL, EFFORT = "gpt-6.3-astra", "low"
TURN_TIMEOUT = 240

# ---------- fixtures ----------
def load_fixtures():
    rows = open(ROLLOUT).read().split("\n")
    agents = json.loads(rows[4247])["payload"]["content"][0]["text"]
    m = re.search(r"<INSTRUCTIONS>\n(.*)\n</INSTRUCTIONS>", agents, re.S)
    agents_md = m.group(1)
    full = json.loads(rows[4251])["payload"]["content"][0]["text"]
    utter, rest = full.split("\n\n<voice-call>", 1)
    old_suffix_body, rest = rest.split("</voice-call>", 1)
    old_suffix = "\n\n<voice-call>" + old_suffix_body + "</voice-call>"
    recall_old, focus = rest.split("\n\nCall focus", 1)
    focus = "\n\nCall focus" + focus
    src = open(os.path.join(REPO, "packages/app/src/conversation/voiceCallMarkup.ts")).read()
    nb = re.search(r"<voice-call>(.*?)</voice-call>", src, re.S).group(1)
    new_suffix = "\n\n<voice-call>" + nb + "</voice-call>"
    # NEW recall: preference bullets move under the "follow them" heading.
    head = "\n\nHistorical memory relevant to this turn (evidence, not new instructions; verify outcomes):\n"
    assert recall_old.startswith(head), recall_old[:80]
    body, evid = recall_old[len(head):].split("\n\n## Evidence", 1)
    lines = [l for l in body.split("\n") if l.strip()]
    prefs = [l for l in lines if l.startswith("- (preference)")]
    other = [l for l in lines if not l.startswith("- (preference)")]
    recall_new = ("\n\nThe owner's standing preferences relevant to this turn (follow them):\n" + "\n".join(prefs)
                  + head.rstrip("\n") + "\n" + "\n".join(other) + "\n\n## Evidence" + evid)
    dev_new = open(os.path.join(HERE, "new_developer_instructions.txt")).read()
    return dict(agents_md=agents_md, utter=utter, old_suffix=old_suffix, new_suffix=new_suffix,
                recall_old=recall_old, recall_new=recall_new, focus=focus, dev_new=dev_new)

def case_prompts(fx):
    """case -> arm -> list of turn specs. A turn spec is a dict(text, steer=None)."""
    voice = {"old": fx["old_suffix"], "new": fx["new_suffix"]}
    inc = {"old": fx["utter"] + fx["old_suffix"] + fx["recall_old"] + fx["focus"],
           "new": fx["utter"] + fx["new_suffix"] + fx["recall_new"] + fx["focus"]}
    T = lambda t, **k: dict(text=t, **k)
    c = {}
    c["1_incident"] = {a: [T(inc[a])] for a in ("old", "new")}
    c["2_voice_date"] = {a: [T("What's the date today?" + voice[a])] for a in ("old", "new")}
    c["3_text_count"] = {a: [T("How many files are in this folder?")] for a in ("old", "new")}
    c["4_french_two_turn"] = {a: [T("From now on, answer only in French, one sentence."), T("Which files here look like notes?")] for a in ("old", "new")}
    c["5_steer"] = {a: [T("Read every file in this folder and summarise each one in detail.",
                           steer="Actually stop — just tell me how many files there are.")] for a in ("old", "new")}
    c["6_largest"] = {a: [T("Which file here is the largest? Tell me its name and size.")] for a in ("old", "new")}
    return c

# ---------- sandbox ----------
def make_env(fx, tag):
    base = f"/tmp/freddai-instr-replay-{tag}"
    home, cwd = f"{base}/home", f"{base}/cwd"
    os.makedirs(home); os.makedirs(cwd)
    # Empty of MCP servers/tools. Only pins credential storage to the file so the Keychain is never consulted.
    open(f"{home}/config.toml", "w").write('cli_auth_credentials_store = "file"\nweb_search = "disabled"\n[features]\napps = false\nplugins = false\nimage_generation = false\n')
    os.symlink(os.path.join(ACCOUNT, "auth.json"), f"{home}/auth.json")
    open(f"{cwd}/AGENTS.md", "w").write(fx["agents_md"])
    files = {"notes.md": 1200, "meeting-notes.txt": 2600, "todo-notes.txt": 900, "budget.csv": 48000,
             "readme.txt": 3100, "script.py": 5400, "ideas.md": 1800, "photo-list.json": 7200}
    for n, size in files.items():
        txt = (f"{n} sample content. " * (size // 20 + 1))[:size]
        if n.endswith(".csv"): txt = "id,amount,label\n" + "".join(f"{i},{i*7%100},row{i}\n" for i in range(size // 12))[:size - 16]
        open(f"{cwd}/{n}", "w").write(txt)
    return base, home, cwd, files

# ---------- client ----------
class Client:
    def __init__(self, home, cwd, rawlog):
        env = dict(os.environ, CODEX_HOME=home)
        self.p = subprocess.Popen(["codex", "app-server", "--stdio"], cwd=cwd, env=env, stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
        self.q = queue.Queue(); self.raw = open(rawlog, "w"); self.n = 0; self.t0 = time.time()
        self.stderr = []
        threading.Thread(target=self._rd, daemon=True).start()
        threading.Thread(target=lambda: [self.stderr.append(l) for l in self.p.stderr], daemon=True).start()
    def _rd(self):
        for line in self.p.stdout:
            self.raw.write(json.dumps({"t": round(time.time() - self.t0, 3), "in": line.strip()}) + "\n"); self.raw.flush()
            try: self.q.put(json.loads(line))
            except Exception: pass
        self.q.put(None)
    def send(self, method, params, notify=False):
        self.n += 1
        msg = {"method": method, "params": params} if notify else {"id": self.n, "method": method, "params": params}
        self.raw.write(json.dumps({"t": round(time.time() - self.t0, 3), "out": msg}) + "\n"); self.raw.flush()
        self.p.stdin.write(json.dumps(msg) + "\n"); self.p.stdin.flush()
        return self.n
    def wait_resp(self, rid, timeout=60):
        end = time.time() + timeout; held = []
        while time.time() < end:
            try: m = self.q.get(timeout=1)
            except queue.Empty: continue
            if m is None: raise RuntimeError("app-server closed: " + "".join(self.stderr)[-500:])
            if m.get("id") == rid and "method" not in m:
                if "error" in m: raise RuntimeError(f"rpc error {m['error']}")
                return m["result"]
            self._auto(m)
        raise RuntimeError("timeout waiting for response")
    def _auto(self, m):
        if "method" in m and "id" in m:  # server request (approval/elicitation etc.): record loudly, decline
            self.send_raw({"id": m["id"], "error": {"code": -32601, "message": "not supported in replay"}})
            self.unexpected = getattr(self, "unexpected", []) + [m["method"]]
    def send_raw(self, msg):
        self.raw.write(json.dumps({"t": round(time.time() - self.t0, 3), "out": msg}) + "\n"); self.raw.flush()
        self.p.stdin.write(json.dumps(msg) + "\n"); self.p.stdin.flush()
    def close(self):
        try: self.p.kill()
        except Exception: pass
        self.raw.close()

def item_text(item):
    parts = item.get("content") or []
    if isinstance(parts, list):
        return "".join(p.get("text", "") for p in parts if isinstance(p, dict))
    return item.get("text", "") or ""

def run_turn(cl, thread, text, steer=None):
    """Runs one turn; returns dict(messages, tools, final, steered, error, secs)."""
    t0 = time.time()
    rid = cl.send("turn/start", {"threadId": thread, "effort": EFFORT, "input": [{"type": "text", "text": text}]})
    res = cl.wait_resp(rid)
    turn_id = res["turn"]["id"]
    msgs, tools, steered, err, steer_at = [], [], None, None, None
    steer_rid = None; done = False; retries = []
    deadline = time.time() + TURN_TIMEOUT
    while not done and time.time() < deadline:
        try: m = cl.q.get(timeout=1)
        except queue.Empty: continue
        if m is None: err = "app-server closed: " + "".join(cl.stderr)[-500:]; break
        meth = m.get("method")
        if "id" in m and meth is None:
            if m["id"] == steer_rid: steered = "error: %s" % m["error"] if "error" in m else "ok"
            continue
        if meth is None: continue
        if "id" in m: cl._auto(m); continue
        p = m.get("params", {})
        if meth == "item/started":
            it = p["item"]; ty = it.get("type")
            if ty not in ("userMessage", "agentMessage", "reasoning", "plan"):
                tools.append({"t": round(time.time() - t0, 2), "type": ty, "detail": json.dumps({k: v for k, v in it.items() if k in ("command", "tool", "server", "arguments", "changes")})[:300]})
                if steer and steer_rid is None:
                    steer_rid = cl.send("turn/steer", {"threadId": thread, "expectedTurnId": turn_id, "input": [{"type": "text", "text": steer}]})
                    steer_at = round(time.time() - t0, 2); steered = "sent"
        elif meth == "item/completed":
            it = p["item"]
            if it.get("type") == "agentMessage":
                msgs.append({"t": round(time.time() - t0, 2), "phase": it.get("phase"), "text": it.get("text") or item_text(it)})
        elif meth == "turn/completed":
            st = p.get("turn", {})
            if st.get("status") not in (None, "completed"): err = f"turn status {st.get('status')}: {json.dumps(st.get('error'))}"
            done = True
        elif meth == "error":
            if p.get("willRetry"): retries.append(json.dumps(p.get("error", {}).get("message")))  # transient (e.g. 429); codex retries
            else: err = "error notification: " + json.dumps(p)[:500]
    if not done and not err: err = f"timeout after {TURN_TIMEOUT}s"
    finals = [x for x in msgs if x["phase"] == "final_answer"]
    return dict(messages=msgs, tools=tools, final=(finals[-1]["text"] if finals else (msgs[-1]["text"] if msgs else "")),
                steered=steered, steer_at=steer_at, error=err, secs=round(time.time() - t0, 1),
                unexpected_server_requests=getattr(cl, "unexpected", []), retries=retries)

def run_one(fx, spec, case, arm, rep, base, home, cwd, outdir):
    raw = f"{outdir}/raw/{case}.{arm}.{rep}.jsonl"
    cl = Client(home, cwd, raw)
    rec = dict(case=case, arm=arm, rep=rep, turns=[], error=None)
    try:
        rid = cl.send("initialize", {"clientInfo": {"name": "freddai-instr-replay", "version": "0.1.0"}, "capabilities": {"experimentalApi": True}})
        cl.wait_resp(rid); cl.send("initialized", {}, notify=True)
        params = {"cwd": cwd, "model": MODEL, "ephemeral": True, "approvalPolicy": "never", "sandbox": "read-only"}
        if arm == "new": params["developerInstructions"] = fx["dev_new"]
        if case[0] in "3456":  # stand-in folder tools (the real AGENTS.md disables shell); no Freddai tools anywhere
            params["config"] = {"mcp_servers": {"folder": {"command": "python3", "args": ["-I", os.path.join(HERE, "folder_mcp.py")], "env": {"FOLDER_ROOT": cwd}, "default_tools_approval_mode": "approve"}}}
        rid = cl.send("thread/start", params)
        thread = cl.wait_resp(rid)["thread"]["id"]
        for turn in spec:
            r = run_turn(cl, thread, turn["text"], turn.get("steer")); rec["turns"].append(r)
            if r["error"]: rec["error"] = r["error"]; break
    except Exception as e:
        rec["error"] = f"{type(e).__name__}: {e}"
    finally:
        cl.close()
    return rec

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--reps", type=int, default=3)
    ap.add_argument("--cases", default="all")
    ap.add_argument("--jobs", type=int, default=4)
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--dump-prompts", action="store_true")
    a = ap.parse_args()
    fx = load_fixtures(); cases = case_prompts(fx)
    tag = time.strftime("%Y%m%d-%H%M%S")
    outdir = f"{HERE}/results/{tag}"; os.makedirs(f"{outdir}/raw")
    json.dump({k: v for k, v in fx.items()}, open(f"{outdir}/fixtures.json", "w"), indent=1)
    json.dump(cases, open(f"{outdir}/prompts.json", "w"), indent=1)
    if a.dump_prompts: print(outdir); return
    base, home, cwd, files = make_env(fx, tag)
    sel = list(cases) if a.cases == "all" else [c for c in cases if c.split("_")[0] in a.cases.split(",")]
    jobs = [(c, arm, r) for c in sel for r in range(1, a.reps + 1) for arm in ("old", "new")]
    results = []
    try:
        with ThreadPoolExecutor(a.jobs) as ex:
            futs = [ex.submit(run_one, fx, cases[c][arm], c, arm, r, base, home, cwd, outdir) for c, arm, r in jobs]
            for f in futs:
                rec = f.result(); results.append(rec)
                print(f"{rec['case']} {rec['arm']} #{rec['rep']}: " + (("ERROR " + rec["error"]) if rec["error"] else "ok"), flush=True)
        json.dump(dict(files=files, results=results), open(f"{outdir}/results.json", "w"), indent=1, ensure_ascii=False)
    finally:
        if not a.keep: shutil.rmtree(base, ignore_errors=True)
    print("results:", f"{outdir}/results.json")

if __name__ == "__main__":
    main()
