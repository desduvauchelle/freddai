#!/usr/bin/env python3
"""buildq: shared build queue for many agent threads on one checkout (macOS, stdlib only).

Subcommands: submit, lease, release, renew, status, cancel, events, recover, mark, fingerprint.
Internal: _runner, _holder.  See `buildq.py --help`.

State dir: $FREDDAI_BUILDQ_DIR or ~/Library/Caches/freddai-buildq
  meta.lock counter.json tickets/ locks/ running/ results/ logs/ marks/ sims/ artifacts/ events.jsonl
"""
import argparse
import contextlib
import fcntl
import hashlib
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
import traceback
import uuid

SELF = os.path.abspath(__file__)
RESOLVED = {"ok", "failed", "drift", "aborted"}
GONE = {"cancelled", "timeout", "abandoned"}
EXIT_DRIFT, EXIT_CRASH, EXIT_WAIT, EXIT_BUILD_TIMEOUT, EXIT_CANCEL = 75, 70, 124, 125, 130
MAX_HOLD_TOTAL = 7200
STORE_KEEP = 3
STORE_STALE = 2 * 86400


class BuildqError(Exception):
    pass


class UsageError(BuildqError):
    pass


class SimBootTimeout(BuildqError):
    pass


_FAULT = {"events_fail": False}  # test-only fault injection (FREDDAI_BUILDQ_TEST_FAULT), armed inside the runner only


# --------------------------------------------------------------------------- state helpers
def state_dir():
    return os.environ.get("FREDDAI_BUILDQ_DIR") or os.path.expanduser("~/Library/Caches/freddai-buildq")


def P(*parts):
    return os.path.join(state_dir(), *parts)


def ensure_dirs():
    for d in ("tickets", "locks", "running", "results", "logs", "marks", "sims", "artifacts", "pins"):
        os.makedirs(P(d), exist_ok=True)


def jwrite(path, obj):
    tmp = "%s.tmp.%d.%d" % (path, os.getpid(), threading.get_ident())
    with open(tmp, "w") as f:
        json.dump(obj, f, indent=1, default=str)
    os.replace(tmp, path)


def jread(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except (FileNotFoundError, ValueError, NotADirectoryError):
        return default


def list_json(d):
    out = []
    try:
        names = sorted(os.listdir(P(d)))
    except FileNotFoundError:
        return out
    for fn in names:
        if fn.endswith(".json"):
            j = jread(P(d, fn))
            if isinstance(j, dict):
                out.append(j)
    return out


@contextlib.contextmanager
def meta_lock():
    fd = os.open(P("meta.lock"), os.O_RDWR | os.O_CREAT, 0o644)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def event(_ev, **kw):
    if _FAULT["events_fail"]:
        raise OSError("injected events failure")
    rec = {"ts": round(time.time(), 3), "event": _ev, "pid": os.getpid()}
    rec.update(kw)
    line = (json.dumps(rec, default=str) + "\n").encode()
    fd = os.open(P("events.jsonl"), os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    try:
        os.write(fd, line)
    finally:
        os.close(fd)


def next_seq():
    c = jread(P("counter.json"), {"seq": 0})
    c["seq"] += 1
    jwrite(P("counter.json"), c)
    return c["seq"]


def current_seq():
    return jread(P("counter.json"), {"seq": 0})["seq"]


def new_id(prefix):
    return "%s-%s-%s" % (prefix, time.strftime("%Y%m%d%H%M%S"), uuid.uuid4().hex[:6])


def sanitize(name):
    return re.sub(r"[^A-Za-z0-9._-]", "_", name)


def canon_res(name):
    """Canonical resource name: sim:<UDID> is always upper case."""
    if name[:4].lower() == "sim:":
        return "sim:" + name[4:].upper()
    return name


def lock_path(name):
    return P("locks", "%s-%s.lock" % (sanitize(name)[:60], hashlib.sha256(name.encode()).hexdigest()[:6]))


# --------------------------------------------------------------------------- process liveness
_PT = {"t": None, "at": 0.0}  # t is None => liveness UNKNOWN (ps failed / no rows)
_PS_LOGGED = {"at": 0.0}


def _ps_failed(reason):
    now = time.time()
    if now - _PS_LOGGED["at"] >= 60:
        _PS_LOGGED["at"] = now
        try:
            event("ps_failed", reason=str(reason)[:200])
        except Exception:
            pass


def _refresh_pt():
    cmd = os.environ.get("FREDDAI_BUILDQ_PS_TABLE") or "ps -axo pid=,lstart=,stat="
    table = {}
    try:
        r = subprocess.run(shlex.split(cmd), capture_output=True, text=True, timeout=15)
        if r.returncode != 0:
            raise RuntimeError("ps exited %d: %s" % (r.returncode, r.stderr.strip()[:100]))
        for line in r.stdout.splitlines():
            parts = line.split()
            if len(parts) < 3:
                continue
            try:
                pid = int(parts[0])
            except ValueError:
                continue
            table[pid] = (" ".join(parts[1:-1]), parts[-1])
        if not table:
            raise RuntimeError("ps returned no rows")
    except Exception as e:  # noqa: fail open, liveness is unknown
        _ps_failed(e)
        _PT["t"], _PT["at"] = None, time.monotonic()
        return None
    _PT["t"], _PT["at"] = table, time.monotonic()
    return table


def proc_table():
    if _PT["at"] and time.monotonic() - _PT["at"] < 0.3:
        return _PT["t"]
    return _refresh_pt()


def ps_known():
    return proc_table() is not None


def proc_start(pid):
    t = _refresh_pt()
    e = t.get(pid) if t is not None else None
    return e[0] if e else None


def pid_alive(pid, start=None):
    """Unknown liveness (ps failed) counts as alive: never treat a failed table as 'everyone is dead'."""
    if not pid:
        return False
    for attempt in (0, 1):
        t = proc_table() if attempt == 0 else _refresh_pt()
        if t is None:
            return True
        e = t.get(pid)
        if e and not e[1].startswith("Z") and (not start or e[0] == start):
            return True
    return False


def record_alive(rec):
    pid = rec.get("runner_pid")
    if not pid:
        return time.time() - rec.get("reserved_at", 0) < 20
    return pid_alive(pid, rec.get("runner_pid_start"))


def group_exists(pgid):
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def kill_group(pgid, proc=None, grace=10.0):
    """SIGTERM, wait up to grace, then SIGKILL. Returns True if anything was signalled."""
    try:
        os.killpg(pgid, signal.SIGTERM)
    except ProcessLookupError:
        return False
    except PermissionError:
        return False
    for sig, wait in ((None, grace), (signal.SIGKILL, 5.0)):
        if sig is not None:
            try:
                os.killpg(pgid, sig)
            except ProcessLookupError:
                return True
        end = time.time() + wait
        while time.time() < end:
            if proc is not None:
                proc.poll()
            if not group_exists(pgid):
                return True
            time.sleep(0.05)
    return True


# --------------------------------------------------------------------------- git fingerprint
def _git(repo, args, inp=None):
    env = dict(os.environ)
    env["GIT_OPTIONAL_LOCKS"] = "0"
    r = subprocess.run(["git", "-C", repo] + args, input=inp, capture_output=True, env=env)
    if r.returncode != 0:
        raise BuildqError("git %s failed: %s" % (" ".join(args), r.stderr.decode(errors="replace").strip()))
    return r.stdout


def repo_root(path=None):
    if path:
        return os.path.realpath(path)
    r = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True)
    if r.returncode != 0:
        raise BuildqError("not in a git repo (use --repo): " + r.stderr.strip())
    return os.path.realpath(r.stdout.strip())


def validate_inputs(repo, inputs):
    for p in inputs or []:
        if p.startswith(":"):
            continue  # magic pathspec (e.g. :(exclude)...): cannot be checked for emptiness
        if _git(repo, ["ls-files", "--", p]).strip() or _git(repo, ["ls-files", "-o", "--exclude-standard", "--", p]).strip():
            continue
        raise UsageError("--input '%s' matches no files" % p)


def compute_manifest(repo, inputs):
    spec = (["--"] + list(inputs)) if inputs else []
    man, modes = {}, {}
    for ent in _git(repo, ["ls-files", "-s", "-z"] + spec).split(b"\0"):
        if not ent:
            continue
        meta, _, path = ent.partition(b"\t")
        mode, sha, _stage = meta.split()
        p = os.fsdecode(path)
        man[p] = sha.decode()
        modes[p] = mode
    to_hash = []
    for name in _git(repo, ["diff-files", "--name-only", "-z"] + spec).split(b"\0"):
        if name:
            p = os.fsdecode(name)
            if modes.get(p) != b"160000":
                to_hash.append(p)
    for name in _git(repo, ["ls-files", "-o", "--exclude-standard", "-z"] + spec).split(b"\0"):
        if name:
            to_hash.append(os.fsdecode(name))
    existing = []
    for p in dict.fromkeys(to_hash):
        full = os.path.join(repo, p)
        if not os.path.lexists(full):
            man[p] = "deleted"
        elif os.path.isdir(full) and not os.path.islink(full):
            man[p] = "dir"
        else:
            existing.append(p)
    if existing:
        out = _git(repo, ["hash-object", "--stdin-paths"], inp=("\n".join(existing) + "\n").encode("utf-8", "surrogateescape"))
        shas = out.decode().split()
        if len(shas) != len(existing):
            raise BuildqError("git hash-object returned %d hashes for %d paths" % (len(shas), len(existing)))
        for p, s in zip(existing, shas):
            man[p] = s
    return man


def manifest_fp(man):
    h = hashlib.sha256()
    for p in sorted(man):
        h.update(("%s\0%s\n" % (p, man[p])).encode("utf-8", "surrogateescape"))
    return h.hexdigest()


def fingerprint(repo, inputs):
    man = compute_manifest(repo, inputs)
    return manifest_fp(man), man


def diff_manifests(a, b):
    return sorted(p for p in set(a) | set(b) if a.get(p) != b.get(p))


def git_describe(repo):
    try:
        head = _git(repo, ["rev-parse", "--short", "HEAD"]).decode().strip()
    except BuildqError:
        head = "nohead"
    try:
        dirty = bool(_git(repo, ["status", "--porcelain"]).strip())
    except BuildqError:
        dirty = False
    return head + ("-dirty" if dirty else "")


def sha_path(p):
    if not os.path.lexists(p):
        return None
    h = hashlib.sha256()
    if os.path.isdir(p) and not os.path.islink(p):
        rels = []
        for root, dirs, files in os.walk(p):
            dirs.sort()
            for f in files:
                rels.append(os.path.relpath(os.path.join(root, f), p))
        for rel in sorted(rels):
            h.update(rel.encode("utf-8", "surrogateescape") + b"\0")
            fp = os.path.join(p, rel)
            if os.path.islink(fp):
                h.update(b"L" + os.readlink(fp).encode("utf-8", "surrogateescape"))
            else:
                try:
                    with open(fp, "rb") as f:
                        for chunk in iter(lambda: f.read(1 << 20), b""):
                            h.update(chunk)
                except OSError:
                    h.update(b"unreadable")
            h.update(b"\0")
        return h.hexdigest()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# --------------------------------------------------------------------------- tickets
def wants(t):
    s = {canon_res(r) for r in (t.get("resources") or [])}
    s |= {canon_res("sim:" + u) for u in (t.get("sim_candidates") or [])}
    return s


def list_tickets():
    return list_json("tickets")


def list_running():
    return list_json("running")


def save_ticket(t):
    jwrite(P("tickets", t["id"] + ".json"), t)


def mark_abandoned(tickets):
    """Caller holds meta lock. Marks tickets whose waiter died. Returns the abandoned ids. Skipped if liveness is unknown."""
    done = []
    if not ps_known():
        return done
    for t in tickets:
        if t.get("status") in ("pending", "attached") and not pid_alive(t.get("pid"), t.get("pid_start")):
            t["status"] = "abandoned"
            save_ticket(t)
            event("ticket_abandoned", ticket=t["id"], pid=t.get("pid"))
            done.append(t["id"])
    return done


def is_oldest(t, tickets):
    """Is t's group (submit) / t (lease) the oldest pending among conflicting pending tickets?"""
    w = wants(t)
    if not w:
        return True
    cands = [u for u in tickets if u.get("status") == "pending" and (wants(u) & w)]
    if not cands:
        return True
    oldest = min(cands, key=lambda u: u["seq"])
    if t.get("type") == "lease":
        return oldest["id"] == t["id"]
    return oldest.get("group") == t.get("group") and oldest.get("type") != "lease"


def clamp_code(c):
    return max(1, min(120, c if c > 0 else 1))


def ps_rows(ps_cmd=None):
    """Process table as [(pid, ppid, command)]. Injectable via ps_cmd or env FREDDAI_BUILDQ_PS (same output shape)."""
    cmd = ps_cmd or os.environ.get("FREDDAI_BUILDQ_PS") or "ps -axo pid=,ppid=,command="
    try:
        out = subprocess.run(shlex.split(cmd) if isinstance(cmd, str) else list(cmd), capture_output=True, text=True, timeout=15).stdout
    except Exception:
        return []
    rows = []
    for line in out.splitlines():
        parts = line.split(None, 2)
        if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
            rows.append((int(parts[0]), int(parts[1]), parts[2] if len(parts) > 2 else ""))
    return rows


def find_thread_id(rows, start_pid):
    """Walk up from start_pid; for each ancestor look at its direct children for `freddai-native ... --mcp <root> <project> <thread>`.
    Returns the thread id (last argv token) or None."""
    ppid_of = {pid: ppid for pid, ppid, _ in rows}
    children = {}
    for pid, ppid, cmd in rows:
        children.setdefault(ppid, []).append((pid, cmd))
    seen = set()
    cur = start_pid
    while cur and cur not in seen:
        seen.add(cur)
        for _pid, cmd in children.get(cur, []):
            if "freddai-native" in cmd and " --mcp " in cmd:
                toks = cmd.split()
                if len(toks) >= 2:
                    return toks[-1]
        cur = ppid_of.get(cur)
    return None


_REQUESTER = {"v": None}


def ticket_requester(ps_cmd=None):
    if _REQUESTER["v"] is not None and ps_cmd is None:
        return _REQUESTER["v"]
    v = None
    for k in ("FREDDAI_THREAD_ID", "FREDDAI_SESSION_ID"):
        if os.environ.get(k):
            v = os.environ[k]
            break
    if v is None:
        tid = find_thread_id(ps_rows(ps_cmd), os.getpid())
        if tid:
            v = "thread:" + tid
    if v is None:
        sid = os.environ.get("CLAUDE_CODE_SESSION_ID") or os.environ.get("CLAUDE_SESSION_ID")
        v = ("session:" + sid) if sid else "pid:%d" % os.getppid()
    if ps_cmd is None:
        _REQUESTER["v"] = v
    return v


def tail_lines(path, n=40):
    try:
        with open(path, "rb") as f:
            data = f.read()[-200000:]
    except OSError:
        return []
    return data.decode(errors="replace").splitlines()[-n:]


def fmt_time(ts):
    return time.strftime("%H:%M:%S", time.localtime(ts)) if ts else "-"


def fmt_dur(s):
    s = int(s)
    return "%dm%02ds" % (s // 60, s % 60) if s >= 60 else "%ds" % s


def self_cmd(sub):
    return "python3 %s %s" % (SELF, sub)


# --------------------------------------------------------------------------- locks
def try_flock_all(names):
    fds = {}
    try:
        for n in sorted({canon_res(x) for x in names}):
            fd = os.open(lock_path(n), os.O_RDWR | os.O_CREAT, 0o644)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except (BlockingIOError, OSError):
                os.close(fd)
                raise
            fds[n] = fd
        return fds
    except (BlockingIOError, OSError):
        for fd in fds.values():
            os.close(fd)
        return None


# --------------------------------------------------------------------------- recovery
def recover_dead(resources=None):
    """Claim and clean running records whose runner/lease process died. Returns list of actions."""
    actions = []
    cand = []
    if not ps_known():
        return actions
    for r in list_running():
        if record_alive(r):
            continue
        if resources is not None:
            rr = set(r.get("resources_held") or []) | set(r.get("resources") or [])
            if rr and not (rr & set(resources)):
                continue
        cand.append(r)
    if not cand:
        return actions
    claimed = []
    with meta_lock():
        for r in cand:
            path = P("running", r["id"] + ".json")
            cur = jread(path)
            if not cur or record_alive(cur):
                continue
            try:
                os.unlink(path)
            except FileNotFoundError:
                continue
            claimed.append(cur)
            if cur.get("type") == "lease":
                t = jread(P("tickets", str(cur.get("ticket")) + ".json"))
                if t and t.get("status") == "active":
                    t["status"] = "abandoned"
                    save_ticket(t)
            else:
                for tid in cur.get("tickets", []):
                    t = jread(P("tickets", tid + ".json"))
                    if not t or t.get("status") != "attached" or t.get("build_id") != cur["id"]:
                        continue
                    t["attempts"] = t.get("attempts", 0) + 1
                    t.pop("build_id", None)
                    if t["attempts"] >= 2:
                        t["status"] = "failed"
                        t["resolved_at"] = time.time()
                        t["resolution"] = {
                            "status": "failed", "reason": "runner_crashed", "exit_code": EXIT_CRASH,
                            "build_id": cur["id"], "log": P("logs", cur["id"] + ".log"),
                            "log_tail": tail_lines(P("logs", cur["id"] + ".log")),
                            "message": "The build runner died twice (killed or crashed) while building this. "
                                       "Check `%s` and `%s`, fix the cause, then resubmit." % (self_cmd("events -n 30"), self_cmd("status")),
                        }
                    else:
                        t["status"] = "pending"
                    save_ticket(t)
    for cur in claimed:
        killed = False
        pgid = cur.get("child_pgid")
        if pgid:
            leader_ok = True
            if cur.get("child_pid") and pid_alive(cur["child_pid"]) and cur.get("child_start") and \
                    not pid_alive(cur["child_pid"], cur["child_start"]):
                leader_ok = False  # pid reused by someone else
            if leader_ok and group_exists(pgid):
                killed = kill_group(pgid)
        if killed:
            event("orphan_killed", id=cur["id"], pgid=pgid, type=cur.get("type", "build"))
        event("runner_crash_recovered", id=cur["id"], type=cur.get("type", "build"),
              runner_pid=cur.get("runner_pid"), child_killed=killed, tickets=cur.get("tickets", []))
        actions.append({"id": cur["id"], "type": cur.get("type", "build"), "child_killed": killed,
                        "tickets": cur.get("tickets", [])})
    return actions


# --------------------------------------------------------------------------- results / blocks
def resolve_ticket(t, status, resolution):
    t["status"] = status
    t["resolved_at"] = time.time()
    t["resolution"] = resolution
    save_ticket(t)


def format_block(t, r):
    L = ["== buildq result =="]
    L.append("status: %s" % r.get("status"))
    if r.get("reason"):
        L.append("reason: %s" % r["reason"])
    L.append("kind: %s   keys: %s" % (t.get("kind"), " ".join(t.get("keys", []))))
    if t.get("label"):
        L.append("label: %s" % t["label"])
    L.append("ticket: %s   build: %s   reused: %s   batch: %s tickets   builds_run: %s   rebuilds: %s" % (
        t["id"], r.get("build_id") or "-", "yes" if r.get("reused") else "no", r.get("batch_size", 1),
        r.get("builds_run", 0), r.get("rebuilds", 0)))
    fp = r.get("fingerprint")
    if fp:
        L.append("fingerprint: %s   git: %s   requested_fingerprint: %s   includes later edits: %s" % (
            fp, r.get("git_describe"), t.get("fingerprint"), "yes" if fp != t.get("fingerprint") else "no"))
    for a in r.get("artifacts", []):
        L.append("artifact: %s  sha256:%s" % (a["path"], a.get("sha256")))
    for n in r.get("notes", []):
        L.append("note: %s" % n)
    if r.get("exit_code") not in (None, 0):
        L.append("exit_code: %s" % r["exit_code"])
    if r.get("failed_phase"):
        L.append("failed_phase: %s" % r["failed_phase"])
    if r.get("drift_paths"):
        L.append("changed_paths: %s" % ", ".join(r["drift_paths"][:30]))
    if r.get("log_tail"):
        L.append("--- last log lines ---")
        L.extend(r["log_tail"])
        L.append("--- end ---")
    if r.get("log"):
        L.append("log: %s" % r["log"])
    if r.get("message"):
        L.append("what to do: %s" % r["message"])
    return "\n".join(L)


def resolution_exit(r):
    if r.get("status") == "ok":
        return 0
    return int(r.get("exit_code") or 1)


# --------------------------------------------------------------------------- submit (waiter)
class Stop(Exception):
    pass


def install_stop_flag():
    flag = {"sig": None}

    def h(signum, _frm):
        flag["sig"] = signum

    for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(s, h)
    return flag


def describe_wait(t, tickets, recs):
    w = wants(t)
    if t.get("status") == "attached":
        r = next((x for x in recs if x["id"] == t.get("build_id")), None)
        if r:
            return "attached to build %s (phase %s, running %s, %d tickets)" % (
                r["id"], r.get("phase"), fmt_dur(time.time() - r.get("started_at", time.time())), len(r.get("tickets", [])))
        return "attached to build %s" % t.get("build_id")
    parts = []
    for r in recs:
        if (set(r.get("resources_held") or []) & w) or (r.get("type", "build") == "build" and r.get("group") == t.get("group")):
            what = r.get("label") or ("%s %s" % (r.get("kind"), " ".join(r.get("keys", []))))
            parts.append("held by %s %s (%s, since %s, runner pid %s)" % (
                r.get("type", "build"), r["id"], what, fmt_time(r.get("started_at") or r.get("reserved_at")), r.get("runner_pid")))
    ahead = [u for u in tickets if u.get("status") == "pending" and u["seq"] < t["seq"] and (wants(u) & w) and u.get("group") != t.get("group")]
    if ahead:
        parts.append("%d conflicting ticket(s) ahead in FIFO" % len(ahead))
    return "; ".join(parts) or "waiting for a runner to start"


def try_spawn(tid, spawned):
    with meta_lock():
        t = jread(P("tickets", tid + ".json"))
        if not t or t.get("status") != "pending":
            return
        tickets = list_tickets()
        mark_abandoned(tickets)
        tickets = [x for x in tickets if x.get("status") != "abandoned"]
        for r in list_running():
            if r.get("type", "build") == "build" and r.get("group") == t["group"] and record_alive(r):
                return
        if not is_oldest(t, tickets):
            return
        bid = new_id("b")
        rec = {"id": bid, "build_id": bid, "type": "build", "group": t["group"], "kind": t["kind"], "keys": t["keys"],
               "resources": t["resources"], "resources_held": [], "runner_pid": None, "phase": "spawning",
               "reserved_at": time.time(), "tickets": [], "label": t.get("label")}
        jwrite(P("running", bid + ".json"), rec)
        p = subprocess.Popen([sys.executable, SELF, "_runner", "--group-ticket", tid, "--build-id", bid],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True, close_fds=True)
        rec["runner_pid"] = p.pid
        rec["runner_pid_start"] = proc_start(p.pid)
        jwrite(P("running", bid + ".json"), rec)
        spawned.append(p)


def cmd_submit(a, cmd):
    ensure_dirs()
    if not cmd:
        print("buildq submit: missing build command after --", file=sys.stderr)
        return 2
    repo = repo_root(a.repo)
    keys = sorted(a.key or [])
    for k in keys:
        if "=" not in k:
            print("buildq submit: --key must be K=V (got %r)" % k, file=sys.stderr)
            return 2
    inputs = list(a.input or [])
    resources = sorted({canon_res(r) for r in (a.resource or [])})
    key_hash = hashlib.sha256(json.dumps([a.kind, keys]).encode()).hexdigest()[:12]
    group = hashlib.sha256(json.dumps([a.kind, keys, repo, cmd, sorted(inputs), resources]).encode()).hexdigest()[:16]
    wait_timeout = a.wait_timeout if a.wait_timeout is not None else float(os.environ.get("FREDDAI_BUILDQ_WAIT_SECS", 2700))
    build_timeout = a.build_timeout if a.build_timeout is not None else float(os.environ.get("FREDDAI_BUILDQ_BUILD_SECS", 2400))
    no_reuse = bool(a.no_reuse or os.environ.get("FREDDAI_BUILDQ_FORCE") == "1")
    validate_inputs(repo, inputs)
    fp, _man = fingerprint(repo, inputs)
    desc = git_describe(repo)
    tid = new_id("t")
    t = {"id": tid, "type": "submit", "kind": a.kind, "keys": keys, "key_hash": key_hash, "group": group,
         "resources": resources, "inputs": inputs, "repo": repo, "cmd": cmd, "fingerprint": fp, "git_describe": desc,
         "pid": os.getpid(), "pid_start": proc_start(os.getpid()), "requester": ticket_requester(), "cwd": os.getcwd(),
         "submitted_at": time.time(), "status": "pending", "attempts": 0, "wait_timeout": wait_timeout,
         "build_timeout": build_timeout, "max_rebuilds": a.max_rebuilds, "no_reuse": no_reuse, "label": a.label,
         "pin_secs": a.pin_secs, "reuse_max_age": a.reuse_max_age}
    with meta_lock():
        t["seq"] = next_seq()
        save_ticket(t)
    event("ticket_submitted", ticket=tid, kind=a.kind, keys=keys, group=group, seq=t["seq"], requester=t["requester"],
          fingerprint=fp, resources=resources)
    flag = install_stop_flag()
    spawned = []
    t0 = time.time()
    last_print = time.time()
    attached_since = None
    log_state = {"bid": None, "off": 0}

    def stream(cur):
        nonlocal last_print
        bid = cur.get("build_id")
        if not bid:
            return
        if log_state["bid"] != bid:
            log_state["bid"], log_state["off"] = bid, 0
        try:
            with open(P("logs", bid + ".log"), "rb") as f:
                f.seek(log_state["off"])
                data = f.read()
        except OSError:
            return
        if data:
            log_state["off"] += len(data)
            sys.stdout.write(data.decode(errors="replace"))
            sys.stdout.flush()
            last_print = time.time()

    def finish(cur):
        stream(cur)
        r = cur["resolution"]
        print(format_block(cur, r))
        sys.stdout.flush()
        if a.json_result:
            jwrite(a.json_result, {"ticket": cur, "resolution": r})
        return resolution_exit(r)

    def terminal(status, code, msg, only_if_pending=False):
        with meta_lock():
            cur = jread(P("tickets", tid + ".json"))
            if cur and cur.get("status") in RESOLVED:
                return finish(cur)
            if only_if_pending and cur.get("status") != "pending":
                return None  # got attached in the meantime: wait-timeout no longer applies
            cur["status"] = status
            cur["resolved_at"] = time.time()
            save_ticket(cur)
        event("ticket_cancelled" if status == "cancelled" else "ticket_timeout", ticket=tid)
        r = {"status": status, "exit_code": code, "message": msg, "build_id": cur.get("build_id"),
             "log": P("logs", cur["build_id"] + ".log") if cur.get("build_id") else None}
        cur["resolution"] = r
        print(format_block(cur, r))
        sys.stdout.flush()
        if a.json_result:
            jwrite(a.json_result, {"ticket": cur, "resolution": r})
        return code

    while True:
        if flag["sig"]:
            return terminal("cancelled", EXIT_CANCEL, "cancelled by signal %s" % flag["sig"])
        for p in spawned:
            p.poll()
        cur = jread(P("tickets", tid + ".json"))
        if cur is None:
            print("[buildq] ticket file vanished", file=sys.stderr)
            return 1
        if cur["status"] in RESOLVED:
            return finish(cur)
        if cur["status"] == "cancelled":
            return terminal("cancelled", EXIT_CANCEL, "cancelled by `cancel`")
        recover_dead()
        cur = jread(P("tickets", tid + ".json")) or cur
        if cur["status"] in RESOLVED:
            return finish(cur)
        if cur["status"] == "pending":
            try_spawn(tid, spawned)
        stream(cur)
        now = time.time()
        if now - last_print >= 30:
            print("[buildq] waiting: %s, elapsed %s" % (describe_wait(cur, list_tickets(), list_running()), fmt_dur(now - t0)))
            sys.stdout.flush()
            last_print = now
        if cur["status"] == "pending":
            attached_since = None
            if now - t0 > wait_timeout:
                who = describe_wait(cur, list_tickets(), list_running())
                msg = "still queued after %ss (wait-timeout applies only while queued). Blocked by: %s. Run `%s` to inspect; resubmit when free." % (
                    int(wait_timeout), who, self_cmd("status"))
                code = terminal("timeout", EXIT_WAIT, msg, only_if_pending=True)
                if code is not None:
                    return code
        elif cur["status"] == "attached":
            if attached_since is None:
                attached_since = now
            bound = build_timeout * (1 + a.max_rebuilds) + 120
            if now - attached_since > bound:
                msg = "the build this ticket is attached to ran longer than the bound %ss (build-timeout x (1+max-rebuilds) + 120s grace) without finishing. Log: %s. Run `%s`." % (
                    int(bound), P("logs", str(cur.get("build_id")) + ".log"), self_cmd("status"))
                return terminal("timeout", EXIT_BUILD_TIMEOUT, msg)
        time.sleep(0.5)


# --------------------------------------------------------------------------- runner
class Runner:
    def __init__(self, bid, lead, held):
        self.bid = bid
        self.group = lead["group"]
        self.resources = lead["resources"]
        self.held = dict(held)  # name -> fd
        self.hlock = threading.Lock()
        self.logpath = P("logs", bid + ".log")
        self.child = None
        self.rec_dirty = True
        self.phase = "starting"
        self.artifacts, self.notes, self.stores = [], [], []
        self.commit = False
        self.cwd = lead["cwd"]
        self.last_rec = None
        self.cur_store = None

    # ----- record helpers
    def update_record(self, **kw):
        with meta_lock():
            path = P("running", self.bid + ".json")
            rec = jread(path)
            if rec is None:
                return
            rec.update(kw)
            jwrite(path, rec)

    def flush_record(self, tickets=None):
        with self.hlock:
            held = sorted(self.held)
        state = (self.phase, held, tickets)
        if state != self.last_rec:
            kw = {"phase": self.phase, "resources_held": held}
            if tickets is not None:
                kw["tickets"] = tickets
            self.update_record(**kw)
            self.last_rec = state

    def log(self, text):
        with open(self.logpath, "ab") as f:
            f.write(text.encode())

    # ----- control lines
    def control(self, line):
        cmd, _, rest = line.partition(" ")
        rest = rest.strip()
        if cmd == "phase":
            self.phase = rest
        elif cmd == "release":
            rest = canon_res(rest)
            with self.hlock:
                fd = self.held.pop(rest, None)
            if fd is not None:
                os.close(fd)
                event("lease_released", id=self.bid, resource=rest, by="runner_release")
        elif cmd == "artifact":
            p = rest if os.path.isabs(rest) else os.path.join(self.cwd, rest)
            if p not in self.artifacts:
                self.artifacts.append(p)
        elif cmd == "store":
            parts = shlex.split(rest)
            if parts:
                p = parts[0] if os.path.isabs(parts[0]) else os.path.join(self.cwd, parts[0])
                self.stores.append((p, parts[1] if len(parts) > 1 else None))
        elif cmd == "note":
            self.notes.append(rest)
        elif cmd == "commit":
            self.commit = True

    def reader(self, proc, logf):
        for raw in iter(proc.stdout.readline, b""):
            logf.write(raw)
            if raw.startswith(b"::buildq "):
                try:
                    self.control(raw.decode(errors="replace").rstrip("\n")[9:])
                except Exception as e:  # noqa
                    logf.write(("[buildq] bad control line: %s\n" % e).encode())

    # ----- ticket management
    def attach_batch(self, snapshot=None, fp_match=None):
        """Under meta lock. Returns list of live attached tickets (this build)."""
        with meta_lock():
            tickets = list_tickets()
            mark_abandoned(tickets)
            live = []
            for t in tickets:
                if t.get("group") != self.group:
                    continue
                st = t.get("status")
                if st == "attached" and t.get("build_id") == self.bid:
                    live.append(t)
                elif st == "pending":
                    ok = (snapshot is not None and t["seq"] <= snapshot) or (fp_match is not None and t["fingerprint"] == fp_match)
                    if ok:
                        t["status"] = "attached"
                        t["build_id"] = self.bid
                        save_ticket(t)
                        live.append(t)
            ids = [t["id"] for t in live]
            path = P("running", self.bid + ".json")
            rec = jread(path)
            if rec is not None:
                rec["tickets"] = ids
                jwrite(path, rec)
                self.last_rec = None
            return sorted(live, key=lambda x: x["seq"])

    def resolve_all(self, status, resolution):
        with meta_lock():
            n = 0
            for t in list_tickets():
                if t.get("status") == "attached" and t.get("build_id") == self.bid:
                    resolve_ticket(t, status, dict(resolution))
                    n += 1
        return n

    # ----- reuse
    def find_reuse(self, fp, max_age=None):
        best = None
        for r in list_json("results"):
            if r.get("status") == "ok" and r.get("group") == self.group and r.get("fingerprint") == fp and not r.get("reused"):
                if best is None or r.get("finished_at", 0) > best.get("finished_at", 0):
                    best = r
        if not best:
            return None, None
        if max_age is not None and time.time() - best.get("finished_at", 0) > max_age:
            return None, "too_old"
        for art in best.get("artifacts", []):
            cur = sha_path(art["path"])
            if cur is None:
                return None, "artifact missing: %s (build %s)" % (art["path"], best["build_id"])
            if cur != art.get("sha256"):
                return None, "artifact changed: %s (build %s)" % (art["path"], best["build_id"])
        return best, None

    # ----- store
    def store_dir(self, lead, fp_start):
        kind = sanitize(lead["kind"])
        return P("artifacts", kind, "%s-%s" % (lead["key_hash"], fp_start[:16]))

    def do_stores(self, lead, fp_start):
        if not self.stores:
            return None
        d = self.store_dir(lead, fp_start)
        if os.path.exists(d):
            if d in active_pins():
                d = "%s-%s" % (d, self.bid)  # never delete a pinned store dir (FORCE / --no-reuse rebuild of the same fingerprint)
                event("store_pinned_kept", dir=self.store_dir(lead, fp_start), new_dir=d)
            shutil.rmtree(d, ignore_errors=True)
        self.cur_store = d
        os.makedirs(d, exist_ok=True)
        for src, name in self.stores:
            if not os.path.lexists(src):
                self.log("[buildq] store: source missing: %s\n" % src)
                continue
            dest = os.path.join(d, name or os.path.basename(src.rstrip("/")))
            if os.path.isdir(src) and not os.path.islink(src):
                if shutil.which("ditto"):
                    subprocess.run(["ditto", src, dest], check=True)
                else:
                    shutil.copytree(src, dest, symlinks=True)
            else:
                shutil.copy2(src, dest)
            if dest not in self.artifacts:
                self.artifacts.append(dest)
            event("artifact_stored", build=self.bid, src=src, dest=dest)
        return d

    def prune_stores(self, lead, keep_dir):
        base = P("artifacts", sanitize(lead["kind"]))
        prefix = lead["key_hash"] + "-"
        try:
            dirs = [os.path.join(base, d) for d in os.listdir(base) if d.startswith(prefix)]
        except FileNotFoundError:
            return
        dirs.sort(key=lambda d: os.path.getmtime(d), reverse=True)
        protected = {keep_dir} if keep_dir else set()
        protected |= set(active_pins())
        for t in list_tickets():
            r = t.get("resolution") or {}
            if t.get("resolved_at") and time.time() - t["resolved_at"] < 7200 and pid_alive(t.get("pid"), t.get("pid_start")):
                for art in r.get("artifacts", []):
                    for d in dirs:
                        if art["path"].startswith(d + os.sep):
                            protected.add(d)
        # Other keys (one per fixture variant) never came back to prune themselves. Nothing reuses a build after 12 h.
        others = [os.path.join(base, d) for d in os.listdir(base) if not d.startswith(prefix)]
        stale = [d for d in others if time.time() - os.path.getmtime(d) > STORE_STALE]
        for d in dirs[STORE_KEEP:] + stale:
            if d not in protected:
                shutil.rmtree(d, ignore_errors=True)
                event("store_pruned", dir=d)

    # ----- execution
    def execute(self, lead, fp_start, n):
        self.artifacts, self.notes, self.stores, self.commit = [], [], [], False
        self.phase = "build"
        cmd = lead["cmd"]
        self.cwd = lead["cwd"] if os.path.isdir(lead["cwd"]) else lead["repo"]
        env = dict(os.environ)
        env.update({"FREDDAI_BUILDQ_RUNNER": self.bid, "FREDDAI_BUILDQ_FINGERPRINT": fp_start,
                    "FREDDAI_BUILDQ_DIR": state_dir(), "FREDDAI_BUILDQ_KIND": lead["kind"]})
        logf = open(self.logpath, "ab", buffering=0)
        logf.write(("=== buildq: build %s run %d fingerprint %s cmd: %s ===\n" % (self.bid, n, fp_start[:12], shlex.join(cmd))).encode())
        try:
            proc = subprocess.Popen(cmd, cwd=self.cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, start_new_session=True)
        except OSError as e:
            logf.write(("[buildq] cannot execute %s: %s\n" % (cmd[0], e)).encode())
            logf.close()
            return {"kind": "exit", "code": 127}
        self.child = proc
        self.update_record(child_pid=proc.pid, child_pgid=proc.pid, child_start=proc_start(proc.pid), phase="build",
                           started_at=time.time(), fp_start=fp_start)
        self.last_rec = None
        th = threading.Thread(target=self.reader, args=(proc, logf), daemon=True)
        th.start()
        t0 = time.time()
        last = 0.0
        outcome = None
        while True:
            try:
                rc = proc.wait(timeout=0.25)
                break
            except subprocess.TimeoutExpired:
                pass
            now = time.time()
            if os.environ.get("FREDDAI_BUILDQ_TEST_FAULT", "").startswith("runner_exception") and now - t0 > 1.0:
                if "events_fail" in os.environ["FREDDAI_BUILDQ_TEST_FAULT"]:
                    _FAULT["events_fail"] = True
                raise RuntimeError("injected runner exception")
            if now - last >= 0.5:
                last = now
                live = self.attach_batch(snapshot=None, fp_match=fp_start)
                self.flush_record([t["id"] for t in live])
                if not live and not self.commit:
                    kill_group(proc.pid, proc)
                    outcome = {"kind": "aborted"}
                    break
                if now - t0 > lead["build_timeout"]:
                    kill_group(proc.pid, proc)
                    outcome = {"kind": "timeout"}
                    break
        th.join(5)
        logf.close()
        try:
            proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            pass
        self.child = None
        self.update_record(child_pid=None, child_pgid=None)
        if outcome:
            return outcome
        return {"kind": "exit", "code": rc}

    def tail(self):
        return tail_lines(self.logpath, 40)

    def run(self):
        bid = self.bid
        rebuilds = 0
        builds_run = 0
        drift_paths = set()
        started = time.time()
        first = True
        while True:
            recover_dead(self.resources)
            with meta_lock():
                snapshot = current_seq()
            live = self.attach_batch(snapshot=snapshot)
            self.flush_record([t["id"] for t in live])
            if not live:
                return
            lead = live[0]
            repo, inputs = lead["repo"], lead["inputs"]
            fp_start, man_start = fingerprint(repo, inputs)
            if first or rebuilds == 0:
                pass
            no_reuse = rebuilds > 0 or any(t.get("no_reuse") for t in live)
            if not no_reuse:
                ages = [t["reuse_max_age"] for t in live if t.get("reuse_max_age") is not None]
                hit, why = self.find_reuse(fp_start, min(ages) if ages else None)
                if hit:
                    res = {"status": "ok", "reused": True, "build_id": hit["build_id"], "fingerprint": hit["fingerprint"],
                           "git_describe": hit.get("git_describe"), "artifacts": hit.get("artifacts", []),
                           "notes": hit.get("notes", []), "builds_run": hit.get("builds_run", 0), "rebuilds": hit.get("rebuilds", 0),
                           "batch_size": len(live), "log": hit.get("log")}
                    write_pins(live, hit.get("artifacts", []))
                    self.resolve_all("ok", res)
                    event("reuse_hit", build=hit["build_id"], tickets=[t["id"] for t in live], fingerprint=fp_start)
                    return
                if why:
                    event("reuse_rejected", reason=why, fingerprint=fp_start, group=self.group)
                    self.log("[buildq] reuse rejected: %s\n" % why)
            first = False
            builds_run += 1
            event("build_started", build=bid, run=builds_run, fingerprint=fp_start, tickets=[t["id"] for t in live], kind=lead["kind"])
            out = self.execute(lead, fp_start, builds_run)
            live_ids = [t["id"] for t in live]
            if out["kind"] == "aborted":
                self.log("=== buildq: aborted (all waiters gone before commit) ===\n")
                event("build_aborted", build=bid, fingerprint=fp_start)
                jwrite(P("results", bid + ".json"), {"build_id": bid, "status": "aborted", "group": self.group, "kind": lead["kind"],
                                                       "keys": lead["keys"], "fp_last": fp_start, "finished_at": time.time(), "log": self.logpath})
                self.resolve_all("aborted", {"status": "aborted", "exit_code": 1, "build_id": bid, "log": self.logpath, "reason": "aborted",
                                             "message": "All waiters left before the build committed; resubmit."})
                return
            if out["kind"] == "timeout":
                self.log("=== buildq: build timeout after %ss ===\n" % int(lead["build_timeout"]))
                event("build_failed", build=bid, reason="build_timeout", fingerprint=fp_start)
                self.finish_fail(lead, fp_start, "build_timeout", EXIT_BUILD_TIMEOUT, builds_run, rebuilds,
                                 "The build exceeded %ss and was killed. Check the log for where it hung, then resubmit." % int(lead["build_timeout"]))
                return
            code = out["code"]
            if code != 0:
                event("build_failed", build=bid, reason="build_failed", exit_code=code, phase=self.phase, fingerprint=fp_start)
                self.finish_fail(lead, fp_start, "build_failed", clamp_code(code), builds_run, rebuilds,
                                 "Read the log above/at the path below, fix the build error, then resubmit.")
                return
            # exit zero: stores, then drift check
            store_d = None
            try:
                store_d = self.do_stores(lead, fp_start)
            except Exception as e:  # noqa
                self.log("[buildq] store failed: %s\n" % e)
                event("build_failed", build=bid, reason="store_failed", error=str(e))
                if self.cur_store:
                    shutil.rmtree(self.cur_store, ignore_errors=True)
                self.finish_fail(lead, fp_start, "store_failed", 1, builds_run, rebuilds, "Storing the artifact failed: %s" % e)
                return
            fp_end, man_end = fingerprint(repo, inputs)
            if fp_end != fp_start:
                changed = diff_manifests(man_start, man_end)
                drift_paths.update(changed)
                event("drift_detected", build=bid, fp_start=fp_start, fp_end=fp_end, paths=changed[:50], rebuilds=rebuilds)
                if store_d:
                    shutil.rmtree(store_d, ignore_errors=True)
                if rebuilds < lead["max_rebuilds"]:
                    rebuilds += 1
                    event("rebuild", build=bid, n=rebuilds)
                    self.log("\n=== buildq: sources changed during the build (%s); rebuild %d of max %d ===\n" % (
                        ", ".join(changed[:5]), rebuilds, lead["max_rebuilds"]))
                    continue
                res = {"status": "drift", "exit_code": EXIT_DRIFT, "reason": "drift", "build_id": bid, "drift_paths": sorted(drift_paths),
                       "builds_run": builds_run, "rebuilds": rebuilds, "log": self.logpath, "batch_size": len(live_ids),
                       "log_tail": self.tail()[-15:],
                       "message": "Inputs kept changing while building (another agent editing them, or the build itself rewrites them): %s. "
                                  "Stop edits to those paths or exclude them from --input, then resubmit." % ", ".join(sorted(drift_paths)[:10])}
                jwrite(P("results", bid + ".json"), dict(res, group=self.group, kind=lead["kind"], keys=lead["keys"], fp_last=fp_end, finished_at=time.time()))
                self.resolve_all("drift", res)
                return
            # stable success
            artifacts = []
            for p in self.artifacts:
                artifacts.append({"path": p, "sha256": sha_path(p)})
            desc = git_describe(repo)
            tickets = [t for t in list_tickets() if t.get("status") == "attached" and t.get("build_id") == bid]
            result = {"build_id": bid, "status": "ok", "group": self.group, "kind": lead["kind"], "keys": lead["keys"],
                      "fingerprint": fp_end, "git_describe": desc, "artifacts": artifacts, "notes": list(self.notes),
                      "builds_run": builds_run, "rebuilds": rebuilds,
                      "batch": [{"ticket": t["id"], "requester": t.get("requester"), "requested_fingerprint": t["fingerprint"],
                                 "matches_request": t["fingerprint"] == fp_end} for t in tickets],
                      "started_at": started, "finished_at": time.time(), "log": self.logpath, "reused": False}
            jwrite(P("results", bid + ".json"), result)
            event("build_finished", build=bid, fingerprint=fp_end, builds_run=builds_run, rebuilds=rebuilds, batch=len(tickets))
            res = {"status": "ok", "reused": False, "build_id": bid, "fingerprint": fp_end, "git_describe": desc, "artifacts": artifacts,
                   "notes": list(self.notes), "builds_run": builds_run, "rebuilds": rebuilds, "batch_size": len(tickets), "log": self.logpath}
            write_pins(tickets, artifacts)
            try:
                self.prune_stores(lead, store_d)
            except Exception as e:  # noqa
                event("store_prune_failed", error=str(e))
            n = self.resolve_all("ok", res)
            event("ticket_resolved", build=bid, count=n, status="ok")
            return

    def finish_fail(self, lead, fp_start, reason, code, builds_run, rebuilds, message):
        res = {"status": "failed", "reason": reason, "exit_code": code, "failed_phase": self.phase, "build_id": self.bid,
               "builds_run": builds_run, "rebuilds": rebuilds, "log": self.logpath, "log_tail": self.tail(), "message": message}
        n = self.resolve_all("failed", res)
        jwrite(P("results", self.bid + ".json"), dict(res, group=self.group, kind=lead["kind"], keys=lead["keys"],
                                                       fp_last=fp_start, finished_at=time.time()))
        event("ticket_resolved", build=self.bid, count=n, status="failed", reason=reason)

    def cleanup(self):
        with self.hlock:
            for fd in self.held.values():
                try:
                    os.close(fd)
                except OSError:
                    pass
            self.held.clear()
        try:
            os.unlink(P("running", self.bid + ".json"))
        except FileNotFoundError:
            pass


def store_dir_of(path):
    base = P("artifacts") + os.sep
    if not path.startswith(base):
        return None
    parts = path[len(base):].split(os.sep)
    return os.path.join(P("artifacts"), *parts[:2]) if len(parts) >= 3 else None


def active_pins():
    """{store_dir: latest unexpired `until`}; expired pin files are deleted."""
    out = {}
    try:
        names = os.listdir(P("pins"))
    except FileNotFoundError:
        return out
    now = time.time()
    for fn in names:
        if not fn.endswith(".json"):
            continue
        j = jread(P("pins", fn))
        if not j:
            continue
        if j.get("until", 0) <= now:
            try:
                os.unlink(P("pins", fn))
            except OSError:
                pass
            continue
        out[j["store_dir"]] = max(out.get(j["store_dir"], 0), j["until"])
    return out


def write_pins(tickets, artifacts):
    d = next((store_dir_of(a["path"]) for a in artifacts if store_dir_of(a["path"])), None)
    if not d:
        return
    for t in tickets:
        secs = t.get("pin_secs")
        secs = 2700.0 if secs is None else float(secs)
        if secs > 0:
            jwrite(P("pins", t["id"] + ".json"), {"ticket": t["id"], "store_dir": d, "until": time.time() + secs})
            event("artifact_pinned", ticket=t["id"], store_dir=d, secs=secs)


def cmd_unpin(a):
    ensure_dirs()
    try:
        os.unlink(P("pins", a.ticket + ".json"))
        event("artifact_unpinned", ticket=a.ticket)
        print("unpinned %s" % a.ticket)
    except FileNotFoundError:
        print("no pin for %s" % a.ticket)
    return 0


def gc_state():
    active_pins()
    now = time.time()
    for d, age in (("tickets", 86400), ("results", 14 * 86400), ("logs", 14 * 86400)):
        try:
            for fn in os.listdir(P(d)):
                p = P(d, fn)
                if now - os.path.getmtime(p) > age:
                    if d == "tickets":
                        j = jread(p) or {}
                        if j.get("status") in ("pending", "attached", "active"):
                            continue
                    os.unlink(p)
        except OSError:
            pass


def cmd_runner(a):
    ensure_dirs()
    lead = jread(P("tickets", a.group_ticket + ".json"))
    bid = a.build_id
    if not lead:
        return 1
    with meta_lock():
        rec = jread(P("running", bid + ".json"))
        if rec is None:
            return 1
        rec.update(runner_pid=os.getpid(), runner_pid_start=proc_start(os.getpid()), phase="acquiring-locks")
        jwrite(P("running", bid + ".json"), rec)
    event("runner_started", build=bid, group=lead["group"], ticket=a.group_ticket)
    gc_state()
    resources = sorted(lead["resources"])
    last_chk = 0.0
    waiting_noted = False
    while True:
        fds = try_flock_all(resources)
        if fds is not None:
            break
        now = time.time()
        if now - last_chk >= 2.0:
            last_chk = now
            mine = [x for x in list_tickets() if x.get("group") == lead["group"] and x.get("status") == "pending"
                    and pid_alive(x.get("pid"), x.get("pid_start"))]
            if not mine:
                event("runner_lock_timeout", build=bid, resources=resources, reason="no live pending ticket")
                try:
                    os.unlink(P("running", bid + ".json"))
                except FileNotFoundError:
                    pass
                return 0
            holders = ["%s %s (%s, pid %s)" % (r.get("type", "build"), r["id"], r.get("label") or r.get("kind") or "-", r.get("runner_pid"))
                       for r in list_running() if r["id"] != bid and (set(r.get("resources_held") or []) & set(resources))]
            with meta_lock():
                rec = jread(P("running", bid + ".json"))
                if rec is not None:
                    rec.update(waiting_for_locks=True, lock_holders=holders, phase="waiting_for_locks")
                    jwrite(P("running", bid + ".json"), rec)
            if not waiting_noted:
                waiting_noted = True
                event("runner_waiting_for_locks", build=bid, holders=holders)
        time.sleep(0.5)
    if waiting_noted:
        with meta_lock():
            rec = jread(P("running", bid + ".json"))
            if rec is not None:
                rec.update(waiting_for_locks=False, lock_holders=[], phase="starting")
                jwrite(P("running", bid + ".json"), rec)
    for n in fds:
        event("lease_acquired", id=bid, resource=n, by="runner")
    r = Runner(bid, lead, fds)
    try:
        r.run()
    except BaseException:
        tb = traceback.format_exc()
        try:
            event("runner_exception", build=bid, traceback=tb)
        except BaseException:
            pass
        try:
            r.log("\n[buildq] RUNNER EXCEPTION:\n" + tb)
        except BaseException:
            pass
        try:
            if r.child is not None:
                kill_group(r.child.pid, r.child)
        except BaseException:
            pass
        resolved = False
        try:
            r.resolve_all("failed", {"status": "failed", "reason": "runner_exception", "exit_code": EXIT_CRASH, "build_id": bid,
                                     "log": r.logpath, "log_tail": r.tail(),
                                     "message": "The build runner hit an internal error (%s). See the log, then resubmit; "
                                                "report it if it repeats." % tb.strip().splitlines()[-1][:200]})
            resolved = True
        except BaseException:
            pass
        if resolved:
            try:
                os.unlink(P("running", bid + ".json"))
            except BaseException:
                pass
        # otherwise leave the record so the next waiter recovers the tickets (attempts+1)
        os._exit(1)
    for n in list(r.held):
        event("lease_released", id=bid, resource=n, by="runner")
    r.cleanup()
    event("runner_exit", build=bid)
    return 0


# --------------------------------------------------------------------------- simulators
def simctl_cmd():
    return shlex.split(os.environ.get("FREDDAI_BUILDQ_SIMCTL") or "xcrun simctl")


def sim_boot_secs():
    try:
        return float(os.environ.get("FREDDAI_BUILDQ_SIM_BOOT_SECS", 300))
    except ValueError:
        return 300.0


def simctl(*args, check=False, timeout=None):
    try:
        r = subprocess.run(simctl_cmd() + list(args), capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise SimBootTimeout("simctl %s timed out after %ss" % (" ".join(args), int(timeout or 0)))
    if check and r.returncode != 0:
        raise BuildqError("simctl %s failed: %s" % (" ".join(args), (r.stderr or r.stdout).strip()))
    return r


def list_sims():
    r = simctl("list", "devices", "available", "-j")
    if r.returncode != 0:
        raise BuildqError("simctl list failed: %s" % (r.stderr or r.stdout).strip())
    try:
        data = json.loads(r.stdout)
    except ValueError:
        raise BuildqError("simctl list returned invalid JSON")
    out = []
    for runtime, devs in (data.get("devices") or {}).items():
        for d in devs:
            if d.get("isAvailable", True) is False:
                continue
            out.append({"udid": d["udid"], "name": d["name"], "state": d.get("state"), "runtime": runtime})
    return out


def choose_sim_candidates(sim, family):
    sims = list_sims()
    if not sim and family and os.environ.get("FREDDAI_BUILDQ_SIM_POOL") != "off":
        pu = pool_get().get(family)
        if pu:
            hit = [x for x in sims if x["udid"] == pu]
            if hit:
                return hit
            event("sim_pool_missing", family=family, udid=pu)
            print("[buildq] WARNING: pool simulator %s for %s is not in `simctl list devices available`; "
                  "falling back to any %s simulator (fix with `sim-pool set %s <udid>` or `sim-pool clear %s`)" % (pu, family, family, family, family),
                  file=sys.stderr)
    if sim:
        by_udid = [s for s in sims if s["udid"] == sim]
        if by_udid:
            return by_udid
        named = [s for s in sims if s["name"] == sim]
        if not named:
            raise BuildqError("no available simulator matches %r" % sim)
        if len(named) > 1:
            raise BuildqError("simulator name %r is ambiguous; use a UDID: %s" % (sim, ", ".join(s["udid"] for s in named)))
        return named
    prefix = {"iphone": "iPhone", "ipad": "iPad"}[family]
    c = [s for s in sims if s["name"].startswith(prefix)]
    if not c:
        raise BuildqError("no available %s simulators" % prefix)
    return c


def sim_order(sims):
    """Preference: sims with a queue record, then Booted, then the rest; stable by (runtime, name, udid)."""
    def rank(s):
        if os.path.exists(P("sims", s["udid"] + ".json")):
            return 0
        return 1 if s["state"] == "Booted" else 2
    return sorted(sims, key=lambda s: (rank(s), s["runtime"], s["name"], s["udid"]))


def pool_get():
    return jread(P("sim-pool.json"), {}) or {}


def cmd_sim_pool(a):
    ensure_dirs()
    pool = pool_get()
    if a.action == "show":
        print(json.dumps(pool, indent=1) if pool else "(no pool sims set)")
        return 0
    if a.action == "set":
        if not a.args or len(a.args) != 2 or a.args[0] not in ("iphone", "ipad"):
            print("usage: sim-pool set <iphone|ipad> <udid>", file=sys.stderr)
            return 2
        pool[a.args[0]] = a.args[1]
        event("sim_pool_set", family=a.args[0], udid=a.args[1])
    else:
        if not a.args or a.args[0] not in ("iphone", "ipad"):
            print("usage: sim-pool clear <iphone|ipad>", file=sys.stderr)
            return 2
        pool.pop(a.args[0], None)
        event("sim_pool_cleared", family=a.args[0])
    jwrite(P("sim-pool.json"), pool)
    return 0


def idle_secs():
    try:
        return float(os.environ.get("FREDDAI_BUILDQ_SIM_IDLE_SECS", 600))
    except ValueError:
        return 600.0


def sim_released(udid):
    """A lease/hold on this sim ended (flock still held by the caller). Queue-booted sims get an idle reaper, not an immediate shutdown."""
    path = P("sims", udid + ".json")
    with meta_lock():
        info = jread(path)
        if not info or not info.get("booted_by_queue"):
            return
        info["last_released_at"] = time.time()
        info["leases_served"] = info.get("leases_served", 0) + 1
        jwrite(path, info)
    if os.environ.get("FREDDAI_BUILDQ_KEEP_SIM") == "1":
        return
    subprocess.Popen([sys.executable, SELF, "_reaper", "--udid", udid, "--released-at", repr(info["last_released_at"])],
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True)


def cmd_reaper(a):
    try:
        time.sleep(idle_secs())
        ensure_dirs()
        udid, released = a.udid, float(a.released_at)
        reason = None
        fds = None
        with meta_lock():
            info = jread(P("sims", udid + ".json"))
            if not info or not info.get("booted_by_queue"):
                reason = "not_queue_booted"
            elif info.get("last_released_at") != released:
                reason = "used_since"
            else:
                for t in list_tickets():
                    if t.get("status") == "pending" and pid_alive(t.get("pid"), t.get("pid_start")) and \
                            (canon_res("sim:" + udid) in wants(t)):
                        reason = "pending_ticket"
                        break
                if reason is None:
                    fds = try_flock_all([canon_res("sim:" + udid)])
                    if fds is None:
                        reason = "in_use"
        if reason:
            event("sim_idle_shutdown_skipped", udid=a.udid, reason=reason)
            return 0
        try:
            r = simctl("shutdown", udid)
            event("sim_idle_shutdown", udid=udid, rc=r.returncode)
            event("sim_shutdown", udid=udid, rc=r.returncode, idle=True)
            try:
                os.unlink(P("sims", udid + ".json"))
            except FileNotFoundError:
                pass
        finally:
            for fd in fds.values():
                os.close(fd)
    except Exception:  # noqa
        try:
            event("sim_idle_shutdown_skipped", udid=a.udid, reason="reaper_exception", error=traceback.format_exc()[-400:])
        except Exception:
            pass
    return 0


def ensure_booted(udid):
    cur = next((s for s in list_sims() if s["udid"] == udid), None)
    if cur and cur["state"] == "Booted":
        return
    r = simctl("boot", udid, timeout=sim_boot_secs())
    if r.returncode != 0:
        again = next((s for s in list_sims() if s["udid"] == udid), None)
        if not (again and again["state"] == "Booted"):
            raise BuildqError("simctl boot %s failed: %s" % (udid, (r.stderr or r.stdout).strip()))
        return
    simctl("bootstatus", udid, "-b", check=True, timeout=sim_boot_secs())
    jwrite(P("sims", udid + ".json"), {"booted_by_queue": True, "at": time.time(), "name": (cur or {}).get("name"),
                                      "last_released_at": None, "leases_served": 0})
    event("sim_booted", udid=udid)


# --------------------------------------------------------------------------- lease
def lease_acquire(a, resources, cands, wait_timeout, label, flag):
    """Wait FIFO and flock everything. Returns dict(lid, ticket, fds, sim)."""
    t = {"id": new_id("l"), "type": "lease", "kind": "lease", "keys": [], "resources": sorted(set(resources)),
         "sim_candidates": [c["udid"] for c in cands], "pid": os.getpid(), "pid_start": proc_start(os.getpid()),
         "requester": ticket_requester(), "cwd": os.getcwd(), "submitted_at": time.time(), "status": "pending",
         "label": label, "group": "lease:" + uuid.uuid4().hex[:8]}
    with meta_lock():
        t["seq"] = next_seq()
        save_ticket(t)
    tid = t["id"]
    event("ticket_submitted", ticket=tid, type="lease", resources=t["resources"], sims=t["sim_candidates"], label=label, seq=t["seq"])
    t0 = last_hb = time.time()
    sims_cache = (0.0, None)

    def bail(status, code, msg):
        with meta_lock():
            cur = jread(P("tickets", tid + ".json")) or t
            cur["status"] = status
            save_ticket(cur)
        event("lease_timeout" if status == "timeout" else "ticket_cancelled", ticket=tid)
        print(msg, file=sys.stderr)
        sys.stderr.flush()
        raise SystemExit(code)

    while True:
        if flag["sig"]:
            bail("cancelled", EXIT_CANCEL, "[buildq] lease cancelled by signal")
        cur = jread(P("tickets", tid + ".json"))
        if cur and cur.get("status") == "cancelled":
            bail("cancelled", EXIT_CANCEL, "[buildq] lease cancelled")
        recover_dead()
        with meta_lock():
            tickets = list_tickets()
            mark_abandoned(tickets)
            tickets = [x for x in tickets if x.get("status") != "abandoned"]
            oldest_now = is_oldest(t, tickets)
        if oldest_now:
            sims = None
            if cands:
                if time.time() - sims_cache[0] > 2.0:
                    allsims = {s["udid"]: s for s in list_sims()}
                    sims_cache = (time.time(), [allsims[c["udid"]] for c in cands if c["udid"] in allsims])
                sims = sim_order(sims_cache[1])
            with meta_lock():
                tickets = list_tickets()
                mark_abandoned(tickets)
                tickets = [x for x in tickets if x.get("status") != "abandoned"]
                if is_oldest(t, tickets):
                    options = [None] if not cands else [s for s in sims]
                    got = None
                    for opt in options:
                        names = list(t["resources"]) + (["sim:" + opt["udid"]] if opt else [])
                        fds = try_flock_all(names)
                        if fds is not None:
                            got = (opt, fds)
                            break
                    if got:
                        opt, fds = got
                        cur = jread(P("tickets", tid + ".json"))
                        cur["status"] = "active"
                        save_ticket(cur)
                        rec = {"id": tid, "type": "lease", "ticket": tid, "label": label, "requester": t["requester"],
                               "runner_pid": os.getpid(), "runner_pid_start": proc_start(os.getpid()),
                               "resources_held": sorted(fds), "started_at": time.time(),
                               "sim": opt["udid"] if opt else None, "sim_name": opt["name"] if opt else None,
                               "detached": False, "expires_at": None}
                        jwrite(P("running", tid + ".json"), rec)
                        for n in fds:
                            event("lease_acquired", id=tid, resource=n, by="lease", label=label)
                        return {"lid": tid, "fds": fds, "sim": opt, "rec": rec}
        now = time.time()
        if now - last_hb >= 30:
            print("[buildq] lease waiting: %s, elapsed %s" % (describe_wait(t, list_tickets(), list_running()), fmt_dur(now - t0)))
            sys.stdout.flush()
            last_hb = now
        if now - t0 > wait_timeout:
            recs = list_running()
            w = wants(t)
            holders = [r for r in recs if set(r.get("resources_held") or []) & w]
            hs = "; ".join("%s (label: %s, requester: %s, pid %s, since %s)" % (
                r["id"], r.get("label") or "-", r.get("requester") or "-", r.get("runner_pid"), fmt_time(r.get("started_at") or r.get("reserved_at")))
                for r in holders) or "tickets ahead of you in the queue"
            bail("timeout", EXIT_WAIT, "[buildq] lease wait timeout after %ss. Held by: %s. Run `%s` to inspect." % (int(wait_timeout), hs, self_cmd("status")))
        time.sleep(0.5)


def lease_cleanup(lid, fds, sim_udid):
    if sim_udid:
        try:
            sim_released(sim_udid)
        except Exception as e:  # noqa
            event("sim_shutdown_failed", udid=sim_udid, error=str(e))
    with meta_lock():
        try:
            os.unlink(P("running", lid + ".json"))
        except FileNotFoundError:
            pass
        t = jread(P("tickets", lid + ".json"))
        if t:
            t["status"] = "done"
            save_ticket(t)
    for n, fd in fds.items():
        try:
            os.close(fd)
        except OSError:
            pass
    event("lease_released", id=lid, by="lease")


def reuse_env_covers(resources, sim_req, family):
    lid = os.environ.get("FREDDAI_BUILDQ_LEASE")
    if not lid:
        return None
    rec = jread(P("running", lid + ".json"))
    if not rec or rec.get("type") != "lease" or not record_alive(rec):
        return None
    held = set(rec.get("resources_held") or [])
    if not {canon_res(r) for r in resources} <= held:
        return None
    rec = dict(rec)
    if sim_req or family:
        sim_env = os.environ.get("FREDDAI_BUILDQ_SIM")
        if not sim_env or canon_res("sim:" + sim_env) not in held:
            return None  # the env sim must actually be held by this live lease
        name = rec.get("sim_name") if (rec.get("sim") or "").upper() == sim_env.upper() else None
        if name is None:
            try:
                name = next((x["name"] for x in list_sims() if x["udid"].upper() == sim_env.upper()), None)
            except BuildqError:
                name = None
        if sim_req and sim_req.upper() != sim_env.upper() and sim_req != name:
            return None
        if family and not (name or "").startswith({"iphone": "iPhone", "ipad": "iPad"}[family]):
            return None
        rec["_sim"] = sim_env
    return rec


def cmd_lease_holds(a):
    rec = jread(P("running", a.lease_id + ".json"))
    if rec and rec.get("type") == "lease" and record_alive(rec) and canon_res(a.resource) in (rec.get("resources_held") or []):
        return 0
    return 1


def run_foreground(cmd, env, flag, hold_timeout):
    proc = subprocess.Popen(cmd, env=env, start_new_session=True)
    t0 = time.time()
    while True:
        try:
            rc = proc.wait(timeout=0.2)
            return rc if rc >= 0 else 128 - rc
        except subprocess.TimeoutExpired:
            pass
        if flag["sig"]:
            kill_group(proc.pid, proc)
            return EXIT_CANCEL
        if hold_timeout and time.time() - t0 > hold_timeout:
            print("[buildq] lease hold-timeout %ss exceeded; killing command" % int(hold_timeout), file=sys.stderr)
            kill_group(proc.pid, proc)
            return EXIT_BUILD_TIMEOUT


def cmd_lease(a, cmd):
    ensure_dirs()
    if not cmd and not a.detach:
        print("buildq lease: missing command after -- (or use --detach)", file=sys.stderr)
        return 2
    resources = [canon_res(r) for r in (a.resource or [])]
    wait_timeout = a.wait_timeout if a.wait_timeout is not None else float(os.environ.get("FREDDAI_BUILDQ_LEASE_WAIT_SECS", 1200))
    hold = a.hold_timeout
    flag = install_stop_flag()
    # re-entrancy
    if a.reuse_env and cmd and not a.detach:
        rec = reuse_env_covers(resources, a.sim, a.sim_family)
        if rec:
            env = dict(os.environ)
            env["FREDDAI_BUILDQ_LEASE"] = rec["id"]
            sd = rec.get("_sim") or rec.get("sim")
            if sd:
                env["FREDDAI_SIM_DEVICE"] = sd
                env["FREDDAI_BUILDQ_SIM"] = sd
            event("lease_reused", id=rec["id"])
            return run_foreground(cmd, env, flag, hold)
    cands = []
    if a.sim or a.sim_family:
        try:
            cands = choose_sim_candidates(a.sim, a.sim_family)
        except BuildqError as e:
            print("buildq lease: %s" % e, file=sys.stderr)
            return 2
    h = lease_acquire(a, resources, cands, wait_timeout, a.label, flag)
    lid, fds, sim = h["lid"], h["fds"], h["sim"]
    udid = sim["udid"] if sim else None
    try:
        recover_dead(list(fds))
        if udid:
            ensure_booted(udid)
    except SimBootTimeout as e:
        event("sim_boot_timeout", udid=udid, error=str(e))
        try:
            simctl("shutdown", udid, timeout=60)
        except BuildqError:
            pass
        lease_cleanup(lid, fds, udid)
        print("buildq lease: simulator %s did not finish booting within %ss (%s). Locks released. Try `xcrun simctl shutdown %s` "
              "(or `xcrun simctl erase %s`), check Xcode/CoreSimulator health, or raise FREDDAI_BUILDQ_SIM_BOOT_SECS." % (
                  udid, int(sim_boot_secs()), e, udid, udid), file=sys.stderr)
        return EXIT_BUILD_TIMEOUT
    except BuildqError as e:
        print("buildq lease: %s" % e, file=sys.stderr)
        lease_cleanup(lid, fds, udid)
        return 1
    env = dict(os.environ)
    env["FREDDAI_BUILDQ_LEASE"] = lid
    if udid:
        env["FREDDAI_SIM_DEVICE"] = udid
        env["FREDDAI_BUILDQ_SIM"] = udid
    if a.detach:
        now = time.time()
        expires = now + min(hold, MAX_HOLD_TOTAL)
        with meta_lock():
            rec = jread(P("running", lid + ".json"))
            rec.update(detached=True, expires_at=expires, hold_started=now)
            jwrite(P("running", lid + ".json"), rec)
        args = [sys.executable, SELF, "_holder", "--lease-id", lid]
        for n, fd in fds.items():
            args += ["--fd", "%s=%d" % (n, fd)]
        p = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True, pass_fds=list(fds.values()))
        with meta_lock():
            rec = jread(P("running", lid + ".json"))
            rec.update(runner_pid=p.pid, runner_pid_start=proc_start(p.pid))
            jwrite(P("running", lid + ".json"), rec)
        for fd in fds.values():
            os.close(fd)
        event("lease_detached", id=lid, holder_pid=p.pid, expires_at=expires, sim=udid)
        print("lease: %s" % lid)
        if udid:
            print("sim: %s" % udid)
        print("expires: %s" % time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(expires)))
        print("release: python3 scripts/buildq.py release %s" % lid)
        return 0
    with meta_lock():
        rec = jread(P("running", lid + ".json"))
        if rec is not None:
            rec["expires_at"] = time.time() + hold
            jwrite(P("running", lid + ".json"), rec)
    try:
        proc = subprocess.Popen(cmd, env=env, start_new_session=True)
    except OSError as e:
        print("buildq lease: cannot execute %s: %s" % (cmd[0], e), file=sys.stderr)
        lease_cleanup(lid, fds, udid)
        return 127
    with meta_lock():
        rec = jread(P("running", lid + ".json"))
        if rec is not None:
            rec.update(child_pid=proc.pid, child_pgid=proc.pid, child_start=proc_start(proc.pid))
            jwrite(P("running", lid + ".json"), rec)
    t0 = time.time()
    code = None
    try:
        while True:
            try:
                rc = proc.wait(timeout=0.2)
                code = rc if rc >= 0 else 128 - rc
                break
            except subprocess.TimeoutExpired:
                pass
            if flag["sig"]:
                kill_group(proc.pid, proc)
                code = EXIT_CANCEL
                break
            if time.time() - t0 > hold:
                print("[buildq] lease hold-timeout %ss exceeded; killing command" % int(hold), file=sys.stderr)
                event("lease_timeout", id=lid, reason="hold_timeout")
                kill_group(proc.pid, proc)
                code = EXIT_BUILD_TIMEOUT
                break
    finally:
        lease_cleanup(lid, fds, udid)
    return code


def cmd_holder(a):
    ensure_dirs()
    lid = a.lease_id
    fds = {}
    for spec in a.fd or []:
        n, _, f = spec.rpartition("=")
        fds[n] = int(f)
    stop = {"v": False}
    for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(s, lambda *_: stop.update(v=True))
    expired = False
    rec = None
    while not stop["v"]:
        rec = jread(P("running", lid + ".json"))
        if rec is None:
            for fd in fds.values():
                os.close(fd)
            return 0
        if time.time() >= (rec.get("expires_at") or 0):
            expired = True
            break
        time.sleep(0.3)
    if expired:
        event("lease_expired", id=lid)
    lease_cleanup(lid, fds, (rec or {}).get("sim"))
    return 0


def cmd_release(a):
    ensure_dirs()
    rec = jread(P("running", a.lease_id + ".json"))
    if not rec:
        print("buildq: lease %s not found (already released or expired)" % a.lease_id)
        return 0
    if not rec.get("detached"):
        print("buildq: lease %s is a foreground lease; it ends when its command exits" % a.lease_id, file=sys.stderr)
        return 2
    if pid_alive(rec.get("runner_pid"), rec.get("runner_pid_start")):
        try:
            os.kill(rec["runner_pid"], signal.SIGTERM)
        except ProcessLookupError:
            pass
        end = time.time() + 20
        while time.time() < end and jread(P("running", a.lease_id + ".json")):
            time.sleep(0.2)
    recover_dead()
    if jread(P("running", a.lease_id + ".json")):
        print("buildq: lease %s still present after release" % a.lease_id, file=sys.stderr)
        return 1
    print("released: %s" % a.lease_id)
    return 0


def cmd_renew(a):
    ensure_dirs()
    with meta_lock():
        rec = jread(P("running", a.lease_id + ".json"))
        if not rec or not rec.get("detached"):
            print("buildq: no detached lease %s" % a.lease_id, file=sys.stderr)
            return 1
        started = rec.get("hold_started") or rec.get("started_at")
        new = time.time() + a.hold_timeout
        cap = started + MAX_HOLD_TOTAL
        if new > cap:
            print("buildq: capped at the 2h total maximum", file=sys.stderr)
            new = cap
        rec["expires_at"] = new
        jwrite(P("running", a.lease_id + ".json"), rec)
    event("lease_renewed", id=a.lease_id, expires_at=new)
    print("lease: %s" % a.lease_id)
    print("expires: %s" % time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(new)))
    return 0


# --------------------------------------------------------------------------- status & misc
ERROR_EVENTS = {"build_failed", "drift_detected", "ticket_timeout", "lease_timeout", "runner_crash_recovered", "orphan_killed",
                "runner_exception", "reuse_rejected", "build_aborted", "runner_lock_timeout", "sim_shutdown_failed"}


def read_events():
    out = []
    try:
        with open(P("events.jsonl")) as f:
            for line in f:
                try:
                    out.append(json.loads(line))
                except ValueError:
                    pass
    except FileNotFoundError:
        pass
    return out


def gather_status():
    now = time.time()
    tickets = list_tickets()
    recs = list_running()
    running, leases, stale = [], [], []
    for r in recs:
        alive = record_alive(r)
        item = dict(r, alive=alive, elapsed=now - (r.get("started_at") or r.get("reserved_at") or now))
        if item.get("tickets"):
            item["requesters"] = [t.get("requester") for t in tickets if t["id"] in item["tickets"]]
        item["log"] = P("logs", r["id"] + ".log")
        if not alive:
            stale.append({"id": r["id"], "reason": "runner process dead", "type": r.get("type", "build")})
        (leases if r.get("type") == "lease" else running).append(item)
    pending = []
    live_pending = [t for t in tickets if t.get("status") == "pending"]
    for t in sorted(live_pending, key=lambda x: x["seq"]):
        alive = pid_alive(t.get("pid"), t.get("pid_start"))
        pending.append({"id": t["id"], "seq": t["seq"], "type": t.get("type"), "kind": t.get("kind"), "keys": t.get("keys"),
                        "label": t.get("label"), "requester": t.get("requester"), "waiter_alive": alive,
                        "waited": now - t["submitted_at"], "blocked_by": describe_wait(t, tickets, recs)})
        if not alive:
            stale.append({"id": t["id"], "reason": "waiter process dead", "type": "ticket"})
    results = sorted(list_json("results"), key=lambda r: r.get("finished_at", 0), reverse=True)[:10]
    results = [{"build_id": r["build_id"], "status": r["status"], "kind": r.get("kind"), "keys": r.get("keys"),
                "reused": r.get("reused", False), "batch": len(r.get("batch", [])), "age": now - r.get("finished_at", now)} for r in results]
    errs = [e for e in read_events() if e["event"] in ERROR_EVENTS][-5:]
    holds = [l for l in leases if l.get("detached")]
    pool = pool_get()
    sims = []
    try:
        names = os.listdir(P("sims"))
    except FileNotFoundError:
        names = []
    for fn in sorted(names):
        if not fn.endswith(".json"):
            continue
        u = fn[:-5]
        info = jread(P("sims", fn), {}) or {}
        user = next((l for l in leases if l.get("sim") == u), None)
        sims.append({"udid": u, "name": info.get("name") or (user or {}).get("sim_name"),
                     "booted_by_queue": bool(info.get("booted_by_queue")), "in_use_by": user["id"] if user else None,
                     "idle_since": info.get("last_released_at"), "leases_served": info.get("leases_served", 0),
                     "pool": [f for f, v in pool.items() if v == u]})
    last_err = errs[-1] if errs else None
    summary = "buildq: %d running, %d pending, %d leases/holds, last error: %s" % (
        len(running), len(pending), len(leases),
        ("%s %s ago" % (last_err["event"], fmt_dur(now - last_err["ts"]))) if last_err else "none")
    return {"summary": summary, "sims": sims, "pool": pool, "running": running, "leases": [l for l in leases if not l.get("detached")], "holds": holds, "pending": pending,
            "results": results, "errors": errs, "stale": stale, "now": now}


def cmd_status(a):
    ensure_dirs()
    clear_dead_tickets()
    s = gather_status()
    if a.json:
        print(json.dumps(s, indent=1, default=str))
        return 0
    print(s["summary"])
    print("RUNNING BUILDS (%d)" % len(s["running"]))
    for r in s["running"]:
        print("  %s  %s %s  phase=%s  elapsed=%s  runner=%s%s  res=%s  tickets=%s  requesters=%s  log=%s" % (
            r["id"], r.get("kind"), " ".join(r.get("keys", [])), r.get("phase"), fmt_dur(r["elapsed"]), r.get("runner_pid"),
            "" if r["alive"] else " (DEAD)", ",".join(r.get("resources_held") or []) or "-", len(r.get("tickets", [])),
            ",".join(str(x) for x in r.get("requesters", [])), r["log"]))
        if r.get("waiting_for_locks"):
            print("      waiting for locks held by: %s" % ("; ".join(r.get("lock_holders") or []) or "?"))
    print("ACTIVE LEASES (%d)" % len(s["leases"]))
    for r in s["leases"]:
        print("  %s  label=%s requester=%s pid=%s res=%s sim=%s since=%s" % (r["id"], r.get("label"), r.get("requester"), r.get("runner_pid"),
              ",".join(r.get("resources_held") or []), r.get("sim") or "-", fmt_time(r.get("started_at"))))
    print("DETACHED HOLDS (%d)" % len(s["holds"]))
    for r in s["holds"]:
        print("  %s  label=%s sim=%s res=%s expires=%s%s" % (r["id"], r.get("label"), r.get("sim") or "-", ",".join(r.get("resources_held") or []),
              time.strftime("%H:%M:%S", time.localtime(r.get("expires_at") or 0)), "" if r["alive"] else " (DEAD)"))
    print("QUEUE-KNOWN SIMULATORS (%d)" % len(s["sims"]))
    for x in s["sims"]:
        print("  %s  %s booted_by_queue=%s  %s  pool=%s" % (x["udid"], x.get("name") or "-", x["booted_by_queue"],
              ("in use by %s" % x["in_use_by"]) if x.get("in_use_by") else ("idle since %s" % fmt_time(x.get("idle_since"))),
              ",".join(x["pool"]) or "-"))
    print("PENDING (%d, FIFO)" % len(s["pending"]))
    for p in s["pending"]:
        print("  #%s %s %s %s %s waited=%s  blocked: %s" % (p["seq"], p["id"], p["type"], p.get("kind"), " ".join(p.get("keys") or []),
              fmt_dur(p["waited"]), p["blocked_by"]))
    print("RECENT RESULTS")
    for r in s["results"]:
        print("  %s %s %s reused=%s batch=%s age=%s" % (r["build_id"], r["status"], r.get("kind"), r["reused"], r["batch"], fmt_dur(r["age"])))
    print("RECENT ERROR EVENTS")
    for e in s["errors"]:
        print("  %s %s %s" % (fmt_time(e["ts"]), e["event"], {k: v for k, v in e.items() if k not in ("ts", "event", "pid")}))
    if s["stale"]:
        print("STALE / DEAD RECORDS (run `recover`)")
        for x in s["stale"]:
            print("  %s %s: %s" % (x["type"], x["id"], x["reason"]))
    return 0


def cmd_cancel(a):
    ensure_dirs()
    with meta_lock():
        t = jread(P("tickets", a.ticket + ".json"))
        if not t:
            print("no such ticket", file=sys.stderr)
            return 1
        if t.get("status") in ("pending", "attached"):
            t["status"] = "cancelled"
            save_ticket(t)
            event("ticket_cancelled", ticket=a.ticket, by="cancel")
            print("cancelled %s" % a.ticket)
            return 0
    print("ticket %s is %s; nothing to cancel" % (a.ticket, t.get("status")))
    return 0


def cmd_events(a):
    ensure_dirs()
    for e in read_events()[-a.n:]:
        print(json.dumps(e))
    return 0


def clear_dead_tickets():
    with meta_lock():
        return mark_abandoned(list_tickets())


def cmd_recover(a):
    ensure_dirs()
    for tid in clear_dead_tickets():
        print("abandoned dead ticket %s" % tid)
    acts = recover_dead()
    for x in acts:
        print("recovered %s %s (child killed: %s, tickets reset: %s)" % (x["type"], x["id"], x["child_killed"], ",".join(x["tickets"]) or "-"))
    if not acts:
        print("nothing to recover")
    return 0


def cmd_mark(a):
    ensure_dirs()
    path = P("marks", sanitize(a.name) + ".json")
    if a.action == "set":
        jwrite(path, {"name": a.name, "value": a.value, "ts": time.time()})
        event("mark_set", name=a.name, value=a.value)
        return 0
    cur = jread(path)
    if a.action == "get":
        if not cur:
            return 1
        print(cur["value"])
        return 0
    return 0 if cur and cur["value"] == a.value else 1


def cmd_fingerprint(a):
    repo = repo_root(a.repo)
    validate_inputs(repo, a.input or [])
    fp, _ = fingerprint(repo, a.input or [])
    print("fingerprint: %s" % fp)
    print("git_describe: %s" % git_describe(repo))
    return 0


# --------------------------------------------------------------------------- CLI
def build_parser():
    ap = argparse.ArgumentParser(prog="buildq.py", description="Shared build queue")
    sp = ap.add_subparsers(dest="sub", required=True)
    s = sp.add_parser("submit")
    s.add_argument("--kind", required=True)
    s.add_argument("--key", action="append")
    s.add_argument("--input", action="append")
    s.add_argument("--resource", action="append")
    s.add_argument("--wait-timeout", type=float)
    s.add_argument("--build-timeout", type=float)
    s.add_argument("--max-rebuilds", type=int, default=2)
    s.add_argument("--repo")
    s.add_argument("--no-reuse", action="store_true")
    s.add_argument("--json-result")
    s.add_argument("--label")
    s.add_argument("--pin-secs", type=float, default=2700)
    s.add_argument("--reuse-max-age", type=float)
    l = sp.add_parser("lease")
    l.add_argument("--resource", action="append")
    l.add_argument("--sim-family", choices=["iphone", "ipad"])
    l.add_argument("--sim")
    l.add_argument("--wait-timeout", type=float)
    l.add_argument("--hold-timeout", type=float, default=1800)
    l.add_argument("--label")
    l.add_argument("--detach", action="store_true")
    l.add_argument("--reuse-env", action="store_true")
    r = sp.add_parser("release")
    r.add_argument("lease_id")
    rn = sp.add_parser("renew")
    rn.add_argument("lease_id")
    rn.add_argument("--hold-timeout", type=float, required=True)
    st = sp.add_parser("status")
    st.add_argument("--json", action="store_true")
    c = sp.add_parser("cancel")
    c.add_argument("ticket")
    e = sp.add_parser("events")
    e.add_argument("-n", type=int, default=30)
    sp.add_parser("recover")
    m = sp.add_parser("mark")
    m.add_argument("action", choices=["set", "get", "check"])
    m.add_argument("name")
    m.add_argument("value", nargs="?")
    f = sp.add_parser("fingerprint")
    f.add_argument("--input", action="append")
    f.add_argument("--repo")
    up = sp.add_parser("unpin")
    up.add_argument("ticket")
    lh = sp.add_parser("lease-holds")
    lh.add_argument("lease_id")
    lh.add_argument("resource")
    sq = sp.add_parser("sim-pool")
    sq.add_argument("action", choices=["set", "show", "clear"])
    sq.add_argument("args", nargs="*")
    rp = sp.add_parser("_reaper")
    rp.add_argument("--udid", required=True)
    rp.add_argument("--released-at", required=True)
    ru = sp.add_parser("_runner")
    ru.add_argument("--group-ticket", required=True)
    ru.add_argument("--build-id", required=True)
    ho = sp.add_parser("_holder")
    ho.add_argument("--lease-id", required=True)
    ho.add_argument("--fd", action="append")
    return ap


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    cmd = []
    if "--" in argv:
        i = argv.index("--")
        argv, cmd = argv[:i], argv[i + 1:]
    a = build_parser().parse_args(argv)
    try:
        if a.sub == "submit":
            return cmd_submit(a, cmd)
        if a.sub == "lease":
            return cmd_lease(a, cmd)
        if a.sub == "mark" and a.action != "get" and a.value is None:
            print("mark %s needs a value" % a.action, file=sys.stderr)
            return 2
        fn = {"release": cmd_release, "renew": cmd_renew, "status": cmd_status, "cancel": cmd_cancel, "events": cmd_events,
              "recover": cmd_recover, "mark": cmd_mark, "fingerprint": cmd_fingerprint, "_runner": cmd_runner,
              "_holder": cmd_holder, "sim-pool": cmd_sim_pool, "_reaper": cmd_reaper,
              "unpin": cmd_unpin, "lease-holds": cmd_lease_holds}[a.sub]
        return fn(a)
    except UsageError as e:
        print("buildq: %s" % e, file=sys.stderr)
        return 2
    except BuildqError as e:
        print("buildq: %s" % e, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
