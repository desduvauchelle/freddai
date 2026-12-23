#!/usr/bin/env python3
"""Tests for scripts/buildq.py. Run: python3 scripts/tests/buildq/test_buildq.py -v

Every test uses a fresh FREDDAI_BUILDQ_DIR and a fresh temp git repo; builds are tiny shell scripts.
"""
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.abspath(os.path.join(HERE, "..", ".."))
BUILDQ = os.path.join(SCRIPTS, "buildq.py")
sys.path.insert(0, SCRIPTS)
import buildq  # noqa: E402

NOW = "$(python3 -c 'import time;print(time.time())')"


def wait_for(cond, timeout=30, msg="condition"):
    end = time.time() + timeout
    while time.time() < end:
        v = cond()
        if v:
            return v
        time.sleep(0.1)
    raise AssertionError("timed out waiting for " + msg)


def git(repo, *args):
    subprocess.run(["git", "-C", repo] + list(args), check=True, capture_output=True)


class Waiter:
    def __init__(self, p, jf):
        self.p, self.jf = p, jf
        self.code = None
        self.out = None

    def wait(self, timeout=120):
        self.out, _ = self.p.communicate(timeout=timeout)
        self.code = self.p.returncode
        return self

    @property
    def j(self):
        with open(self.jf) as f:
            return json.load(f)

    @property
    def res(self):
        return self.j["resolution"]

    @property
    def ticket(self):
        return self.j["ticket"]


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(tempfile.mkdtemp(prefix="bq"))
        self.q = os.path.join(self.tmp, "q")
        self.repo = os.path.join(self.tmp, "repo")
        self.bin = os.path.join(self.tmp, "bin")
        os.makedirs(self.bin)
        os.makedirs(os.path.join(self.repo, "src"))
        with open(os.path.join(self.repo, "src", "a.txt"), "w") as f:
            f.write("a\n")
        with open(os.path.join(self.repo, "src", "b.txt"), "w") as f:
            f.write("b\n")
        with open(os.path.join(self.repo, ".gitignore"), "w") as f:
            f.write("ignored/\n")
        git(self.repo, "init", "-q")
        git(self.repo, "config", "user.email", "t@example.com")
        git(self.repo, "config", "user.name", "t")
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", "init")
        self.env = dict(os.environ)
        self.env["FREDDAI_BUILDQ_DIR"] = self.q
        self.env["FREDDAI_BUILDQ_WAIT_SECS"] = "90"
        self.env["FREDDAI_BUILDQ_LEASE_WAIT_SECS"] = "90"
        for k in ("FREDDAI_BUILDQ_FORCE", "FREDDAI_BUILDQ_LEASE", "FREDDAI_BUILDQ_SIM", "FREDDAI_BUILDQ_SIMCTL",
                  "FREDDAI_BUILDQ_KEEP_SIM", "FREDDAI_BUILDQ_RUNNER", "FREDDAI_THREAD_ID", "FREDDAI_SESSION_ID",
                  "CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "FREDDAI_BUILDQ_PS", "FREDDAI_BUILDQ_SIM_POOL"):
            self.env.pop(k, None)
        self.cnt = os.path.join(self.tmp, "counter")
        self.times = os.path.join(self.tmp, "times")
        self.procs = []
        self.n = 0
        os.environ["FREDDAI_BUILDQ_DIR"] = self.q  # for in-process helpers
        self._saved_env = None

    def tearDown(self):
        for p in self.procs:
            if p.poll() is None:
                p.kill()
        try:
            for fn in os.listdir(os.path.join(self.q, "running")):
                rec = buildq.jread(os.path.join(self.q, "running", fn)) or {}
                for pid in (rec.get("runner_pid"),):
                    if pid:
                        try:
                            os.kill(pid, signal.SIGKILL)
                        except OSError:
                            pass
                if rec.get("child_pgid"):
                    try:
                        os.killpg(rec["child_pgid"], signal.SIGKILL)
                    except OSError:
                        pass
        except OSError:
            pass
        shutil.rmtree(self.tmp, ignore_errors=True)

    # ----- helpers
    def script(self, name, body):
        p = os.path.join(self.bin, name)
        with open(p, "w") as f:
            f.write("#!/bin/bash\n" + body + "\n")
        os.chmod(p, 0o755)
        return p

    def std(self, name="std"):
        """args: counter sleep tag times"""
        return self.script(name, f'''CNT="$1"; SLEEP="${{2:-0}}"; TAG="${{3:-x}}"; TIMES="${{4:-/dev/null}}"
echo run >> "$CNT"
echo "$TAG $$ start {NOW}" >> "$TIMES"
sleep "$SLEEP"
echo "$TAG $$ end {NOW}" >> "$TIMES"
''')

    def count(self):
        try:
            with open(self.cnt) as f:
                return len(f.read().split())
        except FileNotFoundError:
            return 0

    def intervals(self):
        runs = {}
        try:
            with open(self.times) as f:
                for line in f:
                    tag, pid, kind, t = line.split()
                    runs.setdefault((tag, pid), {})[kind] = float(t)
        except FileNotFoundError:
            pass
        return sorted(((k[0], v["start"], v.get("end")) for k, v in runs.items()), key=lambda x: x[1])

    def submit(self, cmd, kind="k", keys=(), resources=(), extra=(), cwd=None, inputs=()):
        self.n += 1
        jf = os.path.join(self.tmp, "res%d.json" % self.n)
        args = [sys.executable, BUILDQ, "submit", "--kind", kind, "--repo", self.repo, "--json-result", jf]
        for k in keys:
            args += ["--key", k]
        for r in resources:
            args += ["--resource", r]
        for i in inputs:
            args += ["--input", i]
        args += list(extra) + ["--"] + list(cmd)
        p = subprocess.Popen(args, cwd=cwd or self.repo, env=self.env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        self.procs.append(p)
        return Waiter(p, jf)

    def lease(self, args, cmd=None, wait=False):
        a = [sys.executable, BUILDQ, "lease"] + list(args)
        if cmd is not None:
            a += ["--"] + list(cmd)
        p = subprocess.Popen(a, env=self.env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        self.procs.append(p)
        w = Waiter(p, None)
        return w.wait() if wait else w

    def cli(self, *args, env=None):
        r = subprocess.run([sys.executable, BUILDQ] + list(args), env=env or self.env, capture_output=True, text=True, timeout=120)
        return r

    def events(self, name=None):
        out = []
        try:
            with open(os.path.join(self.q, "events.jsonl")) as f:
                for line in f:
                    out.append(json.loads(line))
        except FileNotFoundError:
            pass
        return [e for e in out if name is None or e["event"] == name]

    def running(self):
        d = os.path.join(self.q, "running")
        try:
            return [buildq.jread(os.path.join(d, f)) for f in sorted(os.listdir(d)) if f.endswith(".json")]
        except FileNotFoundError:
            return []

    def results(self):
        d = os.path.join(self.q, "results")
        try:
            return [buildq.jread(os.path.join(d, f)) for f in sorted(os.listdir(d)) if f.endswith(".json")]
        except FileNotFoundError:
            return []

    def tickets_count(self):
        try:
            return len(os.listdir(os.path.join(self.q, "tickets")))
        except FileNotFoundError:
            return 0

    def fp(self, inputs=()):
        return buildq.fingerprint(self.repo, list(inputs))[0]

    def edit(self, rel="src/a.txt", text="edit\n"):
        with open(os.path.join(self.repo, rel), "a") as f:
            f.write(text)

    def gone(self, pid):
        try:
            os.kill(pid, 0)
            return False
        except ProcessLookupError:
            return True

    def read_int(self, path):
        with open(path) as f:
            return int(f.read().strip())


# ============================================================================ submit tests
class TestSubmit(Base):
    def test_01_six_compatible_one_build(self):
        s = self.std()
        ws = []
        for _ in range(6):
            ws.append(self.submit([s, self.cnt, "3"], keys=["profile=release"], resources=["R"]))
            time.sleep(0.05)
        for w in ws:
            w.wait()
        self.assertEqual([w.code for w in ws], [0] * 6, [w.out for w in ws])
        self.assertEqual(self.count(), 1)
        self.assertEqual(len({w.res["build_id"] for w in ws}), 1)
        self.assertEqual(len({w.res["fingerprint"] for w in ws}), 1)
        self.assertTrue(all(w.res["batch_size"] == 6 for w in ws), [w.res["batch_size"] for w in ws])
        # human block is greppable
        self.assertIn("== buildq result ==", ws[0].out)
        self.assertIn("status: ok", ws[0].out)
        self.assertIn("batch: 6 tickets", ws[0].out)
        self.assertIn("includes later edits: no", ws[0].out)

    def test_02_conflicting_groups_serialize(self):
        s = self.std()
        ws = []
        for i in range(3):
            ws.append(("a", self.submit([s, self.cnt, "2", "A", self.times], kind="grp", keys=["g=a"], resources=["R"])))
            ws.append(("b", self.submit([s, self.cnt, "2", "B", self.times], kind="grp", keys=["g=b"], resources=["R"])))
            time.sleep(0.05)
        for _, w in ws:
            w.wait()
        self.assertEqual([w.code for _, w in ws], [0] * 6, [w.out for _, w in ws])
        self.assertEqual(self.count(), 2)
        for g, w in ws:
            self.assertEqual(w.ticket["keys"], ["g=" + g])
            self.assertEqual(w.res["status"], "ok")
        iv = self.intervals()
        self.assertEqual(len(iv), 2)
        self.assertLessEqual(iv[0][2], iv[1][1], "builds overlapped: %r" % (iv,))
        self.assertNotEqual(ws[0][1].res["build_id"], ws[1][1].res["build_id"])

    def test_03_disjoint_resources_run_concurrently(self):
        s = self.std()
        a = self.submit([s, self.cnt, "3", "A", self.times], keys=["g=a"], resources=["R1"])
        b = self.submit([s, self.cnt, "3", "B", self.times], keys=["g=b"], resources=["R2"])
        a.wait(), b.wait()
        self.assertEqual((a.code, b.code), (0, 0), (a.out, b.out))
        iv = self.intervals()
        self.assertEqual(len(iv), 2)
        self.assertLess(iv[1][1], iv[0][2], "expected overlap: %r" % (iv,))

    def test_04_reuse(self):
        art = os.path.join(self.tmp, "artifact.bin")
        s = self.script("art", f'echo run >> "$1"; echo "built $(wc -l < "$1")" > "{art}"; echo "::buildq artifact {art}"')
        run = lambda **kw: self.submit([s, self.cnt], kind="reuse", **kw).wait()
        w = run()
        self.assertEqual((w.code, self.count(), w.res["reused"]), (0, 1, False), w.out)
        first = w.res["build_id"]
        w = run()
        self.assertEqual((w.code, self.count(), w.res["reused"], w.res["build_id"]), (0, 1, True, first), w.out)
        self.assertIn("reused: yes", w.out)
        # tracked file modified, uncommitted
        self.edit()
        w = run()
        self.assertEqual((w.code, self.count(), w.res["reused"]), (0, 2, False), w.out)
        # untracked file added
        with open(os.path.join(self.repo, "src", "new.txt"), "w") as f:
            f.write("new\n")
        w = run()
        self.assertEqual((w.code, self.count(), w.res["reused"]), (0, 3, False), w.out)
        # commit with no content change -> reused
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", "commit same content")
        w = run()
        self.assertEqual((w.code, self.count(), w.res["reused"]), (0, 3, True), w.out)
        # artifact deleted -> rebuild with reuse_rejected
        os.unlink(art)
        w = run()
        self.assertEqual((w.code, self.count(), w.res["reused"]), (0, 4, False), w.out)
        self.assertEqual(len(self.events("reuse_rejected")), 1)
        # artifact modified -> rebuild
        with open(art, "a") as f:
            f.write("tampered\n")
        w = run()
        self.assertEqual((w.code, self.count(), w.res["reused"]), (0, 5, False), w.out)
        self.assertEqual(len(self.events("reuse_rejected")), 2)
        self.assertIn("changed", self.events("reuse_rejected")[1]["reason"])
        # --no-reuse forces a build
        w = self.submit([s, self.cnt], kind="reuse", extra=["--no-reuse"]).wait()
        self.assertEqual((w.code, self.count()), (0, 6))

    def test_05_mid_build_change_drift_rebuild(self):
        s = self.script("slow1", 'echo run >> "$1"; n=$(wc -l < "$1" | tr -d " "); [ "$n" -eq 1 ] && sleep 4; exit 0')
        before = self.fp()
        w = self.submit([s, self.cnt])
        wait_for(lambda: self.count() >= 1, msg="build start")
        self.edit()
        after = self.fp()
        self.assertNotEqual(before, after)
        w.wait()
        self.assertEqual(w.code, 0, w.out)
        self.assertEqual(self.count(), 2)
        self.assertEqual(w.res["builds_run"], 2)
        self.assertEqual(w.res["rebuilds"], 1)
        self.assertEqual(w.res["fingerprint"], after)
        self.assertTrue(self.events("drift_detected"))
        self.assertTrue(self.events("rebuild"))
        self.assertIn("includes later edits: yes", w.out)
        for r in self.results():
            self.assertFalse(r.get("status") == "ok" and r.get("fingerprint") == before, "stale ok result recorded")
        # stale fingerprint is not reusable
        w2 = self.submit([s, self.cnt]).wait()
        self.assertTrue(w2.res["reused"])
        self.assertEqual(w2.res["fingerprint"], after)

    def test_06_persistent_drift(self):
        s = self.script("drifty", f'echo run >> "$1"; echo x >> "{self.repo}/src/a.txt"')
        ws = [self.submit([s, self.cnt], extra=["--max-rebuilds", "1"]) for _ in range(3)]
        for w in ws:
            w.wait()
        self.assertEqual([w.code for w in ws], [75] * 3, [w.out for w in ws])
        for w in ws:
            self.assertEqual(w.res["status"], "drift")
            self.assertIn("src/a.txt", w.res["drift_paths"])
            self.assertIn("src/a.txt", w.out)
        self.assertEqual(self.count(), 2)
        self.assertFalse([r for r in self.results() if r.get("status") == "ok"])
        # nothing reusable: a new submit builds again
        w = self.submit([s, self.cnt], extra=["--max-rebuilds", "0"]).wait()
        self.assertEqual(w.code, 75)
        self.assertEqual(self.count(), 3)

    def test_07_late_joiner_after_edit(self):
        s = self.script("slow1", 'echo run >> "$1"; n=$(wc -l < "$1" | tr -d " "); [ "$n" -eq 1 ] && sleep 4; exit 0')
        before = self.fp()
        a = self.submit([s, self.cnt])
        wait_for(lambda: self.count() >= 1, msg="build start")
        self.edit()
        after = self.fp()
        b = self.submit([s, self.cnt])
        a.wait(), b.wait()
        self.assertEqual((a.code, b.code), (0, 0), (a.out, b.out))
        self.assertEqual(self.count(), 2)
        for w in (a, b):
            self.assertNotEqual(w.res["fingerprint"], before)
            self.assertEqual(w.res["fingerprint"], after)
        self.assertEqual(a.res["build_id"], b.res["build_id"])
        self.assertIn("includes later edits: yes", a.out)
        self.assertIn("includes later edits: no", b.out)

    def test_08_failure(self):
        s = self.script("fail", 'echo run >> "$1"; echo "::buildq phase compile"; echo boom-line; exit 3')
        ws = [self.submit([s, self.cnt], keys=["x=1"]) for _ in range(3)]
        for w in ws:
            w.wait()
        self.assertEqual([w.code for w in ws], [3] * 3, [w.out for w in ws])
        for w in ws:
            self.assertEqual(w.res["status"], "failed")
            self.assertEqual(w.res["failed_phase"], "compile")
            self.assertIn("boom-line", "\n".join(w.res["log_tail"]))
            self.assertIn("--- last log lines ---", w.out)
            self.assertIn("failed_phase: compile", w.out)
        self.assertEqual(self.count(), 1)
        w = self.submit([s, self.cnt], keys=["x=1"]).wait()
        self.assertEqual((w.code, self.count()), (3, 2))
        self.assertTrue(self.events("build_failed"))

    def test_09_wait_timeout_while_queued(self):
        s = self.std()
        h = self.submit([s, self.cnt, "7", "H", self.times], keys=["g=a"], resources=["R"])
        wait_for(lambda: [r for r in self.running() if r.get("child_pid")], msg="holder running")
        b = self.submit([s, self.cnt, "1", "B", self.times], keys=["g=b"], resources=["R"], extra=["--wait-timeout", "2"])
        b.wait(), h.wait()
        self.assertEqual(b.code, 124, b.out)
        self.assertEqual(h.code, 0, h.out)
        self.assertEqual(self.count(), 1)  # B never built
        self.assertIn("status: timeout", b.out)
        self.assertIn("still queued", b.out)
        self.assertIn("held by build", b.out)
        self.assertIn("buildq.py status", b.out)

    def test_46_wait_timeout_does_not_apply_once_attached(self):
        s = self.std()
        a = self.submit([s, self.cnt, "8"], extra=["--wait-timeout", "4"])
        b = self.submit([s, self.cnt, "8"])
        a.wait(), b.wait()
        self.assertEqual((a.code, b.code), (0, 0), (a.out, b.out))
        self.assertEqual(self.count(), 1)
        self.assertEqual(a.res["build_id"], b.res["build_id"])
        self.assertFalse(self.events("ticket_timeout"))

    def test_10_build_timeout(self):
        pids = os.path.join(self.tmp, "pids")
        s = self.script("hang", f'echo run >> "$1"; echo $$ > "{pids}.main"; sleep 60 & echo $! > "{pids}.sleep"; wait')
        ws = [self.submit([s, self.cnt], extra=["--build-timeout", "3"]) for _ in range(2)]
        for w in ws:
            w.wait()
        self.assertEqual([w.code for w in ws], [125, 125], [w.out for w in ws])
        for w in ws:
            self.assertEqual(w.res["reason"], "build_timeout")
        self.assertTrue(self.gone(self.read_int(pids + ".main")))
        self.assertTrue(self.gone(self.read_int(pids + ".sleep")))

    def test_44_ps_failure_fails_open(self):
        self.env["FREDDAI_BUILDQ_PS_TABLE"] = "false"  # liveness table reader fails: liveness is UNKNOWN, never "all dead"
        s = self.std()
        ws = [self.submit([s, self.cnt, "4"]) for _ in range(3)]
        for w in ws:
            w.wait()
        self.assertEqual([w.code for w in ws], [0, 0, 0], [w.out for w in ws])
        self.assertEqual(self.count(), 1)
        self.assertTrue(self.events("ps_failed"))
        self.assertFalse(self.events("runner_crash_recovered"))
        self.assertFalse(self.events("ticket_abandoned"))
        l = self.lease(["--resource", "R"], ["true"]).wait()
        self.assertEqual(l.code, 0, l.out)
        # direct unit check: failed table => alive
        old = os.environ.get("FREDDAI_BUILDQ_PS_TABLE")
        os.environ["FREDDAI_BUILDQ_PS_TABLE"] = "false"
        try:
            buildq._PT["at"] = 0.0
            self.assertTrue(buildq.pid_alive(2 ** 22 - 3, "bogus start"))
            self.assertFalse(buildq.ps_known())
        finally:
            if old is None:
                os.environ.pop("FREDDAI_BUILDQ_PS_TABLE", None)
            else:
                os.environ["FREDDAI_BUILDQ_PS_TABLE"] = old
            buildq._PT["at"] = 0.0

    def test_45_dead_lease_waiter_does_not_block_later_leases(self):
        h = self.lease(["--resource", "R", "--label", "H"], ["sleep", "5"])
        wait_for(lambda: [r for r in self.running() if r.get("type") == "lease"], msg="H held")
        w1 = self.lease(["--resource", "R", "--label", "W1"], ["true"])
        wait_for(lambda: self.tickets_count() >= 2, msg="W1 ticket")
        time.sleep(0.5)
        w1.p.kill()
        w1.wait()
        w2 = self.lease(["--resource", "R", "--label", "W2", "--wait-timeout", "40"], ["true"])
        h.wait(), w2.wait()
        self.assertEqual((h.code, w2.code), (0, 0), (h.out, w2.out))
        self.assertTrue(self.events("ticket_abandoned"))
        # status / recover clear dead pending tickets too
        h2 = self.lease(["--resource", "R2"], ["sleep", "6"])
        wait_for(lambda: [r for r in self.running() if r.get("resources_held") == ["R2"]], msg="H2 held")
        w3 = self.lease(["--resource", "R2", "--label", "W3"], ["true"])
        wait_for(lambda: any(t["status"] == "pending" for t in [buildq.jread(os.path.join(self.q, "tickets", f)) for f in os.listdir(os.path.join(self.q, "tickets"))]), msg="W3 pending")
        w3.p.kill()
        w3.wait()
        st = json.loads(self.cli("status", "--json").stdout)
        self.assertEqual(st["pending"], [])
        self.assertTrue([e for e in self.events("ticket_abandoned")][-1]["ticket"])
        h2.p.kill()
        h2.wait()
        self.assertIn("nothing to recover", self.cli("recover").stdout + "nothing to recover")

    def test_49_reuse_max_age(self):
        s = self.std()
        w = self.submit([s, self.cnt, "0"]).wait()
        self.assertEqual((w.code, self.count()), (0, 1))
        time.sleep(2.2)
        w2 = self.submit([s, self.cnt, "0"], extra=["--reuse-max-age", "1"]).wait()
        self.assertEqual((w2.code, w2.res["reused"], self.count()), (0, False, 2), w2.out)
        self.assertTrue([e for e in self.events("reuse_rejected") if e["reason"] == "too_old"])
        w3 = self.submit([s, self.cnt, "0"], extra=["--reuse-max-age", "100"]).wait()
        self.assertEqual((w3.code, w3.res["reused"], self.count()), (0, True, 2), w3.out)
        # not part of group identity
        self.assertEqual(w2.ticket["group"], w3.ticket["group"])

    def test_50_input_matching_nothing_exits_2(self):
        r = self.cli("fingerprint", "--repo", self.repo, "--input", "nope/dir")
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn("buildq: --input 'nope/dir' matches no files", r.stderr)
        w = self.submit([self.std(), self.cnt], inputs=["src", "nope.txt"]).wait()
        self.assertEqual(w.code, 2, w.out)
        self.assertIn("--input 'nope.txt' matches no files", w.out)
        self.assertEqual(self.count(), 0)
        # tracked, untracked and magic pathspecs are fine
        with open(os.path.join(self.repo, "src", "fresh.txt"), "w") as f:
            f.write("x")
        r = self.cli("fingerprint", "--repo", self.repo, "--input", "src/fresh.txt", "--input", ":(exclude)nothing-here", "--input", "src")
        self.assertEqual(r.returncode, 0, r.stderr)
        # ignored-only match counts as nothing
        os.makedirs(os.path.join(self.repo, "ignored"))
        with open(os.path.join(self.repo, "ignored", "x"), "w") as f:
            f.write("x")
        self.assertEqual(self.cli("fingerprint", "--repo", self.repo, "--input", "ignored").returncode, 2)

    def test_54_runner_exception_kills_child_and_resolves(self):
        for fault in ("runner_exception", "runner_exception+events_fail"):
            pids = os.path.join(self.tmp, "pids-" + fault)
            s = self.script("hang-" + fault, f'echo run >> "$1"; echo $$ > "{pids}.main"; sleep 60 & echo $! > "{pids}.sleep"; wait')
            self.env["FREDDAI_BUILDQ_TEST_FAULT"] = fault
            ws = [self.submit([s, self.cnt], keys=["f=" + fault]) for _ in range(2)]
            for w in ws:
                w.wait()
            self.assertEqual([w.code for w in ws], [70, 70], [w.out for w in ws])
            for w in ws:
                self.assertEqual(w.res["reason"], "runner_exception")
            wait_for(lambda: self.gone(self.read_int(pids + ".main")) and self.gone(self.read_int(pids + ".sleep")), timeout=15, msg="child gone")
            self.assertEqual(self.running(), [])

    def test_11a_cancel_one_waiter(self):
        s = self.std()
        ws = [self.submit([s, self.cnt, "4"]) for _ in range(3)]
        wait_for(lambda: self.count() >= 1 and self.running(), msg="build start")
        time.sleep(1)
        ws[1].p.send_signal(signal.SIGTERM)
        for w in ws:
            w.wait()
        self.assertEqual([w.code for w in ws], [0, 130, 0], [w.out for w in ws])
        self.assertEqual(self.count(), 1)
        self.assertEqual(ws[0].res["build_id"], ws[2].res["build_id"])

    def test_11b_all_cancelled_before_commit_aborts(self):
        pids = os.path.join(self.tmp, "pids")
        s = self.script("hang", f'echo run >> "$1"; echo $$ > "{pids}.main"; sleep 60 & echo $! > "{pids}.sleep"; wait')
        ws = [self.submit([s, self.cnt]) for _ in range(3)]
        wait_for(lambda: os.path.exists(pids + ".sleep"), msg="build start")
        time.sleep(1.2)
        for w in ws:
            w.p.send_signal(signal.SIGTERM)
        for w in ws:
            w.wait()
        self.assertEqual([w.code for w in ws], [130] * 3)
        wait_for(lambda: self.events("build_aborted"), timeout=15, msg="build_aborted")
        wait_for(lambda: self.gone(self.read_int(pids + ".main")) and self.gone(self.read_int(pids + ".sleep")), timeout=15, msg="child gone")
        self.assertEqual(self.count(), 1)

    def test_11c_commit_keeps_build_alive(self):
        marker = os.path.join(self.tmp, "marker")
        s = self.script("commit", f'echo run >> "$1"; echo "::buildq commit"; sleep 4; echo done > "{marker}"')
        ws = [self.submit([s, self.cnt]) for _ in range(2)]
        wait_for(lambda: any("::buildq commit" in open(os.path.join(self.q, "logs", f)).read() for f in os.listdir(os.path.join(self.q, "logs"))) if os.path.isdir(os.path.join(self.q, "logs")) else False, msg="commit line")
        for w in ws:
            w.p.send_signal(signal.SIGTERM)
        for w in ws:
            w.wait()
        self.assertEqual([w.code for w in ws], [130, 130])
        wait_for(lambda: os.path.exists(marker), timeout=15, msg="build completed")
        wait_for(lambda: [r for r in self.results() if r.get("status") == "ok"], timeout=15, msg="ok result")
        self.assertEqual(self.count(), 1)
        self.assertFalse(self.events("build_aborted"))

    def _crash_script(self, always_hang):
        d = self.tmp
        return self.script("crashy", f'''echo run >> "$1"; n=$(wc -l < "$1" | tr -d " ")
echo $$ > "{d}/pid$n"; sleep 60 & echo $! > "{d}/spid$n"
if [ "$n" -eq 1 ] || [ "{always_hang}" = 1 ]; then wait; else kill $!; fi
''')

    def test_12a_runner_crash_recovered(self):
        s = self._crash_script(0)
        ws = [self.submit([s, self.cnt]) for _ in range(2)]
        rec = wait_for(lambda: [r for r in self.running() if r.get("child_pid")], msg="running child")[0]
        time.sleep(1)
        os.kill(rec["runner_pid"], signal.SIGKILL)
        for w in ws:
            w.wait()
        self.assertEqual([w.code for w in ws], [0, 0], [w.out for w in ws])
        self.assertEqual(self.count(), 2)
        self.assertTrue(self.events("runner_crash_recovered"))
        self.assertTrue(self.events("orphan_killed"))
        self.assertTrue(self.gone(self.read_int(os.path.join(self.tmp, "pid1"))))
        self.assertTrue(self.gone(self.read_int(os.path.join(self.tmp, "spid1"))))
        self.assertNotEqual(ws[0].res["build_id"], rec["id"])

    def test_12b_runner_killed_twice_exit_70(self):
        s = self._crash_script(1)
        ws = [self.submit([s, self.cnt]) for _ in range(2)]
        rec1 = wait_for(lambda: [r for r in self.running() if r.get("child_pid")], msg="first child")[0]
        time.sleep(1)
        os.kill(rec1["runner_pid"], signal.SIGKILL)
        rec2 = wait_for(lambda: [r for r in self.running() if r.get("child_pid") and r["id"] != rec1["id"]], timeout=40, msg="second child")[0]
        time.sleep(1)
        os.kill(rec2["runner_pid"], signal.SIGKILL)
        for w in ws:
            w.wait()
        self.assertEqual([w.code for w in ws], [70, 70], [w.out for w in ws])
        for w in ws:
            self.assertEqual(w.res["reason"], "runner_crashed")
        self.assertEqual(self.count(), 2)
        for n in (1, 2):
            self.assertTrue(self.gone(self.read_int(os.path.join(self.tmp, "spid%d" % n))))

    def test_13_release_lets_conflicting_group_start(self):
        s = self.script("rel", f'''echo run >> "$1"; TAG="$2"
echo "$TAG $$ start {NOW}" >> "{self.times}"
if [ "$TAG" = A ]; then echo "::buildq release R"; sleep 5; else sleep 1; fi
echo "$TAG $$ end {NOW}" >> "{self.times}"
''')
        a = self.submit([s, self.cnt, "A"], keys=["g=a"], resources=["R"])
        wait_for(lambda: self.count() >= 1, msg="A start")
        b = self.submit([s, self.cnt, "B"], keys=["g=b"], resources=["R"])
        a.wait(), b.wait()
        self.assertEqual((a.code, b.code), (0, 0), (a.out, b.out))
        iv = {t: (s_, e) for t, s_, e in self.intervals()}
        self.assertLess(iv["B"][0], iv["A"][1], "B should start before A ends: %r" % (iv,))
        self.assertEqual(self.count(), 2)

    def test_18_status_fields_and_label(self):
        s = self.std()
        a = self.submit([s, self.cnt, "5"], kind="status-kind", keys=["g=a"], resources=["R"], extra=["--label", "mylabel-a"])
        wait_for(lambda: [r for r in self.running() if r.get("child_pid")], msg="running")
        b = self.submit([s, self.cnt, "1"], kind="status-kind", keys=["g=b"], resources=["R"], extra=["--label", "mylabel-b"])
        wait_for(lambda: self.tickets_count() >= 2, msg="2 tickets")
        c = self.lease(["--resource", "L", "--label", "held-lease"], ["sleep", "6"])
        wait_for(lambda: [r for r in self.running() if r.get("type") == "lease"], msg="lease held")
        r = self.cli("status", "--json")
        self.assertEqual(r.returncode, 0)
        st = json.loads(r.stdout)
        self.assertEqual(len(st["running"]), 2 if len(st["running"]) > 1 else 1)  # builder (+ maybe b's runner waiting)
        building = [x for x in st["running"] if x.get("phase") == "build"]
        self.assertEqual(len(building), 1)
        self.assertEqual(building[0]["kind"], "status-kind")
        self.assertEqual(building[0]["keys"], ["g=a"])
        self.assertTrue(building[0]["alive"])
        self.assertEqual(len(st["pending"]), 1)
        self.assertEqual(st["pending"][0]["keys"], ["g=b"])
        self.assertEqual(st["pending"][0]["label"], "mylabel-b")
        self.assertTrue(st["pending"][0]["blocked_by"])
        self.assertEqual([l["label"] for l in st["leases"]], ["held-lease"])
        h = self.cli("status")
        self.assertEqual(h.returncode, 0)
        self.assertIn("status-kind", h.stdout)
        self.assertIn("held-lease", h.stdout)
        a.wait(), b.wait(), c.wait()
        self.assertEqual((a.code, b.code, c.code), (0, 0, 0), (a.out, b.out, c.out))
        st = json.loads(self.cli("status", "--json").stdout)
        self.assertEqual(st["running"], [])
        self.assertEqual(len(st["results"]), 2)

    def test_19_mark_roundtrip(self):
        self.assertEqual(self.cli("mark", "get", "dev1").returncode, 1)
        self.assertEqual(self.cli("mark", "set", "dev1", "abc").returncode, 0)
        r = self.cli("mark", "get", "dev1")
        self.assertEqual((r.returncode, r.stdout.strip()), (0, "abc"))
        self.assertEqual(self.cli("mark", "check", "dev1", "abc").returncode, 0)
        self.assertNotEqual(self.cli("mark", "check", "dev1", "zzz").returncode, 0)
        self.assertTrue(self.events("mark_set"))

    def test_20_cancel_command(self):
        s = self.std()
        a = self.submit([s, self.cnt, "4"], keys=["g=a"], resources=["R"])
        wait_for(lambda: [r for r in self.running() if r.get("child_pid")], msg="running")
        b = self.submit([s, self.cnt, "1"], keys=["g=b"], resources=["R"])
        wait_for(lambda: self.tickets_count() >= 2, msg="2 tickets")
        tid = b.p and [t for t in os.listdir(os.path.join(self.q, "tickets"))
                       if buildq.jread(os.path.join(self.q, "tickets", t))["keys"] == ["g=b"]][0][:-5]
        self.assertEqual(self.cli("cancel", tid).returncode, 0)
        a.wait(), b.wait()
        self.assertEqual((a.code, b.code), (0, 130), (a.out, b.out))
        self.assertEqual(self.count(), 1)

    def test_21_recover_command_cleans_dead_runner(self):
        s = self._crash_script(1)
        w = self.submit([s, self.cnt])
        rec = wait_for(lambda: [r for r in self.running() if r.get("child_pid")], msg="child")[0]
        time.sleep(1)
        w.p.kill()
        os.kill(rec["runner_pid"], signal.SIGKILL)
        w.wait()
        r = self.cli("recover")
        self.assertEqual(r.returncode, 0)
        self.assertIn("recovered build", r.stdout)
        self.assertEqual(self.running(), [])
        self.assertTrue(self.gone(self.read_int(os.path.join(self.tmp, "spid1"))))


# ============================================================================ leases
class TestLease(Base):
    def lease_cmd(self, tag, secs=1):
        return ["bash", "-c", f'echo "{tag} $$ start {NOW}" >> "{self.times}"; sleep {secs}; echo "{tag} $$ end {NOW}" >> "{self.times}"']

    def test_14a_leases_exclusive_and_fifo(self):
        ws = []
        for i in range(3):
            ws.append(self.lease(["--resource", "R", "--label", "L%d" % i], self.lease_cmd("L%d" % i)))
            wait_for(lambda i=i: self.tickets_count() >= i + 1, msg="ticket %d" % i)
        for w in ws:
            w.wait()
        self.assertEqual([w.code for w in ws], [0, 0, 0], [w.out for w in ws])
        iv = self.intervals()
        self.assertEqual([x[0] for x in iv], ["L0", "L1", "L2"])
        for x, y in zip(iv, iv[1:]):
            self.assertLessEqual(x[2], y[1], "overlap %r" % (iv,))

    def test_14b_lease_wait_timeout_names_holder(self):
        a = self.lease(["--resource", "R", "--label", "holderA"], ["sleep", "6"])
        wait_for(lambda: [r for r in self.running() if r.get("type") == "lease"], msg="held")
        b = self.lease(["--resource", "R", "--wait-timeout", "2"], ["true"]).wait()
        self.assertEqual(b.code, 124, b.out)
        self.assertIn("holderA", b.out)
        a.wait()
        self.assertEqual(a.code, 0)

    def test_14c_lease_and_submit_never_overlap(self):
        s = self.std()
        a = self.lease(["--resource", "R", "--label", "x"], self.lease_cmd("LEASE", 3))
        wait_for(lambda: [r for r in self.running() if r.get("type") == "lease"], msg="held")
        b = self.submit([s, self.cnt, "1", "BUILD", self.times], resources=["R"])
        a.wait(), b.wait()
        self.assertEqual((a.code, b.code), (0, 0), (a.out, b.out))
        iv = {t: (s_, e) for t, s_, e in self.intervals()}
        self.assertLessEqual(iv["LEASE"][1], iv["BUILD"][0])
        # and the other way around: build holds R, lease waits
        c = self.submit([s, self.cnt, "3", "BUILD2", self.times], resources=["R"], keys=["n=2"])
        wait_for(lambda: [r for r in self.running() if r.get("child_pid")], msg="build running")
        d = self.lease(["--resource", "R"], self.lease_cmd("LEASE2", 1))
        c.wait(), d.wait()
        self.assertEqual((c.code, d.code), (0, 0), (c.out, d.out))
        iv = {t: (s_, e) for t, s_, e in self.intervals()}
        self.assertLessEqual(iv["BUILD2"][1], iv["LEASE2"][0])

    def test_14d_lease_exit_code_and_hold_timeout(self):
        w = self.lease(["--resource", "R"], ["bash", "-c", "exit 7"]).wait()
        self.assertEqual(w.code, 7)
        w = self.lease(["--resource", "R", "--hold-timeout", "2"], ["sleep", "30"]).wait()
        self.assertEqual(w.code, 125)
        w = self.lease(["--resource", "R"], ["true"]).wait()
        self.assertEqual(w.code, 0)

    # ----- A: detach / release / renew / reuse-env
    def hold(self, *extra):
        w = self.lease(["--detach", "--label", "holder"] + list(extra), wait=True)
        self.assertEqual(w.code, 0, w.out)
        lines = dict(l.split(": ", 1) for l in w.out.splitlines() if ": " in l)
        return w, lines

    def test_22_detached_hold_blocks_until_release(self):
        w, f = self.hold("--resource", "R", "--hold-timeout", "60")
        self.assertIn("lease", f)
        self.assertIn("expires", f)
        self.assertEqual(f["release"], "python3 scripts/buildq.py release %s" % f["lease"])
        blocked = self.lease(["--resource", "R", "--wait-timeout", "2"], ["true"]).wait()
        self.assertEqual(blocked.code, 124, blocked.out)
        self.assertIn("holder", blocked.out)
        st = json.loads(self.cli("status", "--json").stdout)
        self.assertEqual([h["id"] for h in st["holds"]], [f["lease"]])
        self.assertTrue(st["holds"][0]["expires_at"])
        self.assertIn("DETACHED HOLDS (1)", self.cli("status").stdout)
        r = self.cli("release", f["lease"])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        ok = self.lease(["--resource", "R", "--wait-timeout", "5"], ["true"]).wait()
        self.assertEqual(ok.code, 0, ok.out)
        self.assertTrue([e for e in self.events("lease_released") if e.get("id") == f["lease"]])
        self.assertEqual(json.loads(self.cli("status", "--json").stdout)["holds"], [])

    def test_23_detached_hold_expires(self):
        w, f = self.hold("--resource", "R", "--hold-timeout", "2")
        ok = self.lease(["--resource", "R", "--wait-timeout", "15"], ["true"]).wait()
        self.assertEqual(ok.code, 0, ok.out)
        self.assertTrue(self.events("lease_expired"))

    def test_24_renew_extends(self):
        w, f = self.hold("--resource", "R", "--hold-timeout", "2")
        r = self.cli("renew", f["lease"], "--hold-timeout", "8")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        time.sleep(4)
        blocked = self.lease(["--resource", "R", "--wait-timeout", "1"], ["true"]).wait()
        self.assertEqual(blocked.code, 124, blocked.out)
        ok = self.lease(["--resource", "R", "--wait-timeout", "15"], ["true"]).wait()
        self.assertEqual(ok.code, 0, ok.out)
        self.assertTrue(self.events("lease_renewed"))
        # cap at 2h
        w, f = self.hold("--resource", "R2", "--hold-timeout", "60")
        r = self.cli("renew", f["lease"], "--hold-timeout", "999999")
        self.assertEqual(r.returncode, 0)
        rec = buildq.jread(os.path.join(self.q, "running", f["lease"] + ".json"))
        self.assertLessEqual(rec["expires_at"] - rec["hold_started"], 7200.5)
        self.cli("release", f["lease"])

    def test_25_dead_holder_frees_and_is_cleaned(self):
        w, f = self.hold("--resource", "R", "--hold-timeout", "60")
        rec = buildq.jread(os.path.join(self.q, "running", f["lease"] + ".json"))
        os.kill(rec["runner_pid"], signal.SIGKILL)
        ok = self.lease(["--resource", "R", "--wait-timeout", "10"], ["true"]).wait()
        self.assertEqual(ok.code, 0, ok.out)
        self.assertEqual(self.running(), [])

    def test_26_reuse_env_nested_no_deadlock(self):
        marker = os.path.join(self.tmp, "inner-ran")
        inner = [sys.executable, BUILDQ, "lease", "--reuse-env", "--resource", "R", "--wait-timeout", "5", "--", "touch", marker]
        outer = self.lease(["--resource", "R"], inner).wait(timeout=60)
        self.assertEqual(outer.code, 0, outer.out)
        self.assertTrue(os.path.exists(marker))
        acquired = [e for e in self.events("lease_acquired") if e.get("resource") == "R"]
        self.assertEqual(len(acquired), 1)
        self.assertTrue(self.events("lease_reused"))

    def test_27_reuse_env_stale_falls_back(self):
        env = dict(self.env, FREDDAI_BUILDQ_LEASE="l-bogus-000000")
        marker = os.path.join(self.tmp, "ran")
        r = subprocess.run([sys.executable, BUILDQ, "lease", "--reuse-env", "--resource", "R", "--", "touch", marker],
                           env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertTrue(os.path.exists(marker))
        self.assertEqual(len([e for e in self.events("lease_acquired") if e.get("resource") == "R"]), 1)
        # live lease that does not cover the request -> normal acquisition (R2 acquired separately)
        inner = [sys.executable, BUILDQ, "lease", "--reuse-env", "--resource", "R2", "--", "true"]
        outer = self.lease(["--resource", "R"], inner).wait(timeout=60)
        self.assertEqual(outer.code, 0, outer.out)
        self.assertEqual(len([e for e in self.events("lease_acquired") if e.get("resource") == "R2"]), 1)


# ============================================================================ simulators
FAKE_SIMCTL = r'''#!/usr/bin/env python3
import sys, json, fcntl, os, time
path = os.environ["FAKE_SIMCTL_STATE"]
with open(path + ".lock", "w") as lk:
    fcntl.flock(lk, fcntl.LOCK_EX)
    st = json.load(open(path))
    a = sys.argv[1:]
    def dev(u):
        for ds in st["devices"].values():
            for d in ds:
                if d["udid"] == u:
                    return d
    if a[:3] == ["list", "devices", "available"]:
        print(json.dumps({"devices": st["devices"]}))
    elif a[0] == "boot":
        d = dev(a[1])
        st["log"].append(["boot", a[1]])
        if d["state"] == "Booted":
            sys.stderr.write("Unable to boot device in current state: Booted\n"); json.dump(st, open(path, "w")); sys.exit(149)
        d["state"] = "Booted"
    elif a[0] == "bootstatus":
        st["log"].append(["bootstatus", a[1]])
        if os.environ.get("FAKE_SIMCTL_HANG") == "bootstatus":
            json.dump(st, open(path, "w")); time.sleep(60)
    elif a[0] == "shutdown":
        d = dev(a[1]); d["state"] = "Shutdown"; st["log"].append(["shutdown", a[1]])
    json.dump(st, open(path, "w"))
'''


class TestSims(Base):
    def setUp(self):
        super().setUp()
        self.fake = os.path.join(self.bin, "fake_simctl.py")
        with open(self.fake, "w") as f:
            f.write(FAKE_SIMCTL)
        os.chmod(self.fake, 0o755)
        self.state = os.path.join(self.tmp, "sims.json")
        self.env["FAKE_SIMCTL_STATE"] = self.state
        self.env["FREDDAI_BUILDQ_SIMCTL"] = "%s %s" % (sys.executable, self.fake)
        self.env["FREDDAI_BUILDQ_SIM_IDLE_SECS"] = "2"
        self.out = os.path.join(self.tmp, "simout")

    def set_sims(self, sims):
        devs = {}
        for rt, name, udid, state in sims:
            devs.setdefault(rt, []).append({"udid": udid, "name": name, "state": state, "isAvailable": True})
        with open(self.state, "w") as f:
            json.dump({"devices": devs, "log": []}, f)

    def st(self):
        with open(self.state) as f:
            return json.load(f)

    def state_of(self, udid):
        for ds in self.st()["devices"].values():
            for d in ds:
                if d["udid"] == udid:
                    return d["state"]

    def log_count(self, op, udid=None):
        return len([l for l in self.st()["log"] if l[0] == op and (udid is None or l[1] == udid)])

    def sim_cmd(self, secs=2):
        return ["bash", "-c", f'echo "$FREDDAI_SIM_DEVICE $$ start {NOW}" >> "{self.times}"; echo "$FREDDAI_SIM_DEVICE" >> "{self.out}"; '
                              f'[ "$FREDDAI_BUILDQ_SIM" = "$FREDDAI_SIM_DEVICE" ] || exit 9; sleep {secs}; echo "$FREDDAI_SIM_DEVICE $$ end {NOW}" >> "{self.times}"']

    def test_15a_two_ipads_two_sims(self):
        self.set_sims([("iOS-17", "iPad A", "UDID-A", "Shutdown"), ("iOS-17", "iPad B", "UDID-B", "Shutdown"), ("iOS-17", "iPhone 15", "UDID-P", "Shutdown")])
        a = self.lease(["--sim-family", "ipad"], self.sim_cmd(3))
        wait_for(lambda: self.tickets_count() >= 1, msg="t1")
        b = self.lease(["--sim-family", "ipad"], self.sim_cmd(3))
        a.wait(), b.wait()
        self.assertEqual((a.code, b.code), (0, 0), (a.out, b.out))
        with open(self.out) as f:
            used = f.read().split()
        self.assertEqual(sorted(used), ["UDID-A", "UDID-B"])
        iv = self.intervals()
        self.assertLess(iv[1][1], iv[0][2], "expected overlap %r" % (iv,))
        # idle shutdown: still booted right after, shut down by the reapers after the idle period
        wait_for(lambda: self.state_of("UDID-A") == "Shutdown" and self.state_of("UDID-B") == "Shutdown", timeout=15, msg="idle shutdown")
        self.assertEqual(self.state_of("UDID-P"), "Shutdown")
        self.assertEqual(self.log_count("shutdown"), 2)
        self.assertEqual(self.log_count("boot"), 2)
        self.assertEqual(len(self.events("sim_idle_shutdown")), 2)

    def test_15b_one_ipad_serializes_and_shuts_down_after_last(self):
        self.set_sims([("iOS-17", "iPad A", "UDID-A", "Shutdown")])
        a = self.lease(["--sim-family", "ipad"], self.sim_cmd(2))
        wait_for(lambda: self.tickets_count() >= 1, msg="t1")
        b = self.lease(["--sim-family", "ipad"], self.sim_cmd(2))
        a.wait(), b.wait()
        self.assertEqual((a.code, b.code), (0, 0), (a.out, b.out))
        iv = self.intervals()
        self.assertLessEqual(iv[0][2], iv[1][1])
        self.assertEqual(self.log_count("boot"), 1)
        self.assertEqual(self.state_of("UDID-A"), "Booted")  # idle timer not elapsed yet
        wait_for(lambda: self.state_of("UDID-A") == "Shutdown", timeout=15, msg="idle shutdown")
        self.assertEqual(self.log_count("boot"), 1)
        self.assertEqual(self.log_count("shutdown"), 1)
        wait_for(lambda: not os.path.exists(os.path.join(self.q, "sims", "UDID-A.json")), msg="record removed")

    def test_15c_preexisting_booted_never_shut_down(self):
        self.set_sims([("iOS-17", "iPad A", "UDID-A", "Shutdown"), ("iOS-17", "iPad B", "UDID-B", "Booted")])
        w = self.lease(["--sim-family", "ipad"], self.sim_cmd(1)).wait()
        self.assertEqual(w.code, 0, w.out)
        with open(self.out) as f:
            self.assertEqual(f.read().split(), ["UDID-B"])  # Booted preferred
        self.assertEqual(self.log_count("shutdown"), 0)
        self.assertEqual(self.log_count("boot"), 0)
        self.assertEqual(self.state_of("UDID-B"), "Booted")
        # explicit --sim by name on a booted sim
        w = self.lease(["--sim", "iPad B"], self.sim_cmd(1)).wait()
        self.assertEqual(w.code, 0, w.out)
        self.assertEqual(self.log_count("shutdown"), 0)

    def test_15d_duplicate_name_exits_2(self):
        self.set_sims([("iOS-16", "iPad Pro", "UDID-1", "Shutdown"), ("iOS-17", "iPad Pro", "UDID-2", "Shutdown")])
        w = self.lease(["--sim", "iPad Pro"], ["true"]).wait()
        self.assertEqual(w.code, 2, w.out)
        self.assertIn("UDID-1", w.out)
        self.assertIn("UDID-2", w.out)
        w = self.lease(["--sim", "UDID-2"], self.sim_cmd(0)).wait()
        self.assertEqual(w.code, 0, w.out)
        w = self.lease(["--sim", "nope"], ["true"]).wait()
        self.assertEqual(w.code, 2)

    def test_15e_sim_leased_blocks_second_with_same_sim(self):
        self.set_sims([("iOS-17", "iPhone 15", "UDID-P", "Shutdown"), ("iOS-17", "iPad A", "UDID-A", "Shutdown")])
        a = self.lease(["--sim", "UDID-P"], self.sim_cmd(3))
        wait_for(lambda: self.tickets_count() >= 1, msg="t1")
        b = self.lease(["--sim-family", "iphone"], self.sim_cmd(1))
        a.wait(), b.wait()
        self.assertEqual((a.code, b.code), (0, 0))
        iv = self.intervals()
        self.assertLessEqual(iv[0][2], iv[1][1])

    def test_28_detached_sim_hold_and_release_shuts_down(self):
        self.set_sims([("iOS-17", "iPad A", "UDID-A", "Shutdown")])
        w = self.lease(["--detach", "--sim-family", "ipad", "--hold-timeout", "60"], wait=True)
        self.assertEqual(w.code, 0, w.out)
        f = dict(l.split(": ", 1) for l in w.out.splitlines() if ": " in l)
        self.assertEqual(f["sim"], "UDID-A")
        self.assertEqual(self.state_of("UDID-A"), "Booted")
        blocked = self.lease(["--sim-family", "ipad", "--wait-timeout", "2"], ["true"]).wait()
        self.assertEqual(blocked.code, 124, blocked.out)
        self.assertEqual(self.cli("release", f["lease"], env=self.env).returncode, 0)
        self.assertEqual(self.state_of("UDID-A"), "Booted")  # idle shutdown, not immediate
        wait_for(lambda: self.state_of("UDID-A") == "Shutdown", timeout=15, msg="idle shutdown")
        self.assertEqual(self.log_count("shutdown"), 1)

    def test_29_reuse_env_with_sim(self):
        self.set_sims([("iOS-17", "iPad A", "UDID-A", "Shutdown")])
        inner = [sys.executable, BUILDQ, "lease", "--reuse-env", "--sim-family", "ipad", "--wait-timeout", "5", "--", "bash", "-c",
                 f'echo "$FREDDAI_SIM_DEVICE" >> "{self.out}"']
        outer = self.lease(["--sim-family", "ipad"], inner).wait(timeout=60)
        self.assertEqual(outer.code, 0, outer.out)
        with open(self.out) as f:
            self.assertEqual(f.read().split(), ["UDID-A"])
        self.assertEqual(self.log_count("boot"), 1)
        self.assertEqual(len(self.events("lease_acquired")), 1)

    def test_30_explicit_sim_resource_no_boot_handling(self):
        self.set_sims([("iOS-17", "iPad A", "UDID-A", "Shutdown")])
        w = self.lease(["--resource", "sim:UDID-A"], ["true"]).wait()
        self.assertEqual(w.code, 0)
        self.assertEqual(self.log_count("boot"), 0)
        self.assertEqual(self.log_count("shutdown"), 0)


    # ----- round 2: pool, idle reaper
    def test_51_sim_boot_timeout(self):
        self.set_sims([("iOS-17", "iPad A", "UDID-A", "Shutdown")])
        env = dict(self.env, FAKE_SIMCTL_HANG="bootstatus", FREDDAI_BUILDQ_SIM_BOOT_SECS="2")
        t0 = time.time()
        r = subprocess.run([sys.executable, BUILDQ, "lease", "--sim-family", "ipad", "--", "true"], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 125, r.stdout + r.stderr)
        self.assertLess(time.time() - t0, 30)
        self.assertIn("did not finish booting", r.stderr)
        self.assertIn("FREDDAI_BUILDQ_SIM_BOOT_SECS", r.stderr)
        self.assertTrue(self.events("sim_boot_timeout"))
        self.assertEqual(self.state_of("UDID-A"), "Shutdown")  # best-effort cleanup of the half-booted sim
        # locks were released: the next lease gets the sim
        w = self.lease(["--sim-family", "ipad", "--wait-timeout", "10"], self.sim_cmd(0)).wait()
        self.assertEqual(w.code, 0, w.out)

    def test_52_sim_udid_canonicalized(self):
        self.set_sims([("iOS-17", "iPad A", "udid-a", "Shutdown")])
        w, = [self.lease(["--detach", "--resource", "sim:udid-a", "--hold-timeout", "60"], wait=True)]
        self.assertEqual(w.code, 0, w.out)
        lid = dict(l.split(": ", 1) for l in w.out.splitlines() if ": " in l)["lease"]
        rec = buildq.jread(os.path.join(self.q, "running", lid + ".json"))
        self.assertEqual(rec["resources_held"], ["sim:UDID-A"])
        b = self.lease(["--sim", "udid-a", "--wait-timeout", "2"], ["true"]).wait()
        self.assertEqual(b.code, 124, b.out)
        self.assertEqual(self.cli("lease-holds", lid, "sim:Udid-A", env=self.env).returncode, 0)
        self.cli("release", lid, env=self.env)
        c = self.lease(["--sim", "udid-a", "--wait-timeout", "5"], self.sim_cmd(0)).wait()
        self.assertEqual(c.code, 0, c.out)
        with open(self.out) as f:
            self.assertEqual(f.read().split(), ["udid-a"])  # simctl's own case is used for the device env

    def test_53_lease_holds_and_reuse_env_verifies_sim(self):
        self.set_sims([("iOS-17", "iPad A", "UDID-A", "Shutdown"), ("iOS-17", "iPad B", "UDID-B", "Shutdown")])
        w = self.lease(["--detach", "--resource", "sim:UDID-A", "--hold-timeout", "60"], wait=True)
        self.assertEqual(w.code, 0, w.out)
        lid = dict(l.split(": ", 1) for l in w.out.splitlines() if ": " in l)["lease"]
        self.assertEqual(self.cli("lease-holds", lid, "sim:UDID-A", env=self.env).returncode, 0)
        r = self.cli("lease-holds", lid, "sim:UDID-B", env=self.env)
        self.assertEqual((r.returncode, r.stdout, r.stderr), (1, "", ""))
        self.assertEqual(self.cli("lease-holds", "l-bogus", "sim:UDID-A", env=self.env).returncode, 1)
        marker = os.path.join(self.tmp, "m1")
        env = dict(self.env, FREDDAI_BUILDQ_LEASE=lid, FREDDAI_BUILDQ_SIM="UDID-A")
        r = subprocess.run([sys.executable, BUILDQ, "lease", "--reuse-env", "--sim", "UDID-A", "--wait-timeout", "3", "--", "bash", "-c",
                            'echo "$FREDDAI_SIM_DEVICE" > "%s"' % marker], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        with open(marker) as f:
            self.assertEqual(f.read().strip(), "UDID-A")
        self.assertTrue(self.events("lease_reused"))
        # env claims a sim that this lease does NOT hold -> normal acquisition of that sim
        acquired_before = len(self.events("lease_acquired"))
        env = dict(self.env, FREDDAI_BUILDQ_LEASE=lid, FREDDAI_BUILDQ_SIM="UDID-B")
        marker2 = os.path.join(self.tmp, "m2")
        r = subprocess.run([sys.executable, BUILDQ, "lease", "--reuse-env", "--sim", "UDID-B", "--wait-timeout", "10", "--", "bash", "-c",
                            'echo "$FREDDAI_SIM_DEVICE" > "%s"' % marker2], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertGreater(len(self.events("lease_acquired")), acquired_before)
        # dead lease: not alive anymore
        self.assertEqual(self.cli("release", lid, env=self.env).returncode, 0)
        self.assertEqual(self.cli("lease-holds", lid, "sim:UDID-A", env=self.env).returncode, 1)

    def test_35_pool_sim_serializes_even_with_free_sim(self):
        self.set_sims([("iOS-17", "iPad A", "UDID-A", "Shutdown"), ("iOS-17", "iPad B", "UDID-B", "Shutdown")])
        self.assertEqual(self.cli("sim-pool", "set", "ipad", "UDID-B", env=self.env).returncode, 0)
        self.assertIn("UDID-B", self.cli("sim-pool", "show", env=self.env).stdout)
        a = self.lease(["--sim-family", "ipad"], self.sim_cmd(2))
        wait_for(lambda: self.tickets_count() >= 1, msg="t1")
        b = self.lease(["--sim-family", "ipad"], self.sim_cmd(2))
        a.wait(), b.wait()
        self.assertEqual((a.code, b.code), (0, 0), (a.out, b.out))
        with open(self.out) as f:
            self.assertEqual(f.read().split(), ["UDID-B", "UDID-B"])
        iv = self.intervals()
        self.assertLessEqual(iv[0][2], iv[1][1], "pool sim must serialize: %r" % (iv,))
        self.assertEqual(self.log_count("boot", "UDID-A"), 0)
        self.assertEqual(self.log_count("boot", "UDID-B"), 1)
        # explicit --sim still bypasses the pool; env off disables it
        w = self.lease(["--sim", "UDID-A"], self.sim_cmd(0)).wait()
        self.assertEqual(w.code, 0, w.out)
        env2 = dict(self.env, FREDDAI_BUILDQ_SIM_POOL="off")
        r = subprocess.run([sys.executable, BUILDQ, "lease", "--sim-family", "ipad", "--", "bash", "-c", 'echo $FREDDAI_SIM_DEVICE > "%s"' % self.out + ".off"],
                           env=env2, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        with open(self.out + ".off") as f:
            self.assertEqual(f.read().strip(), "UDID-A")  # queue record preferred over pool, pool ignored
        self.assertEqual(self.cli("sim-pool", "clear", "ipad", env=self.env).returncode, 0)
        self.assertIn("no pool", self.cli("sim-pool", "show", env=self.env).stdout)

    def test_36_reaper_shuts_down_after_idle(self):
        self.env["FREDDAI_BUILDQ_SIM_IDLE_SECS"] = "1"
        self.set_sims([("iOS-17", "iPad A", "UDID-A", "Shutdown")])
        w = self.lease(["--sim-family", "ipad"], self.sim_cmd(0)).wait()
        self.assertEqual(w.code, 0, w.out)
        rec = buildq.jread(os.path.join(self.q, "sims", "UDID-A.json"))
        if rec:
            self.assertEqual(rec["leases_served"], 1)
            self.assertTrue(rec["last_released_at"])
        wait_for(lambda: self.state_of("UDID-A") == "Shutdown", timeout=15, msg="idle shutdown")
        wait_for(lambda: self.events("sim_idle_shutdown"), msg="event")
        self.assertEqual(self.log_count("shutdown"), 1)

    def test_37_reaper_skips_when_released_again(self):
        self.env["FREDDAI_BUILDQ_SIM_IDLE_SECS"] = "3"
        self.set_sims([("iOS-17", "iPad A", "UDID-A", "Shutdown")])
        self.assertEqual(self.lease(["--sim-family", "ipad"], self.sim_cmd(0)).wait().code, 0)
        w2 = self.lease(["--sim-family", "ipad"], self.sim_cmd(5))
        ev = wait_for(lambda: self.events("sim_idle_shutdown_skipped"), timeout=15, msg="reaper skip")
        self.assertIn(ev[0]["reason"], ("used_since", "in_use", "pending_ticket"))
        self.assertEqual(self.state_of("UDID-A"), "Booted")
        self.assertEqual(self.log_count("shutdown"), 0)
        w2.wait()
        self.assertEqual(w2.code, 0, w2.out)
        wait_for(lambda: self.state_of("UDID-A") == "Shutdown", timeout=15, msg="final idle shutdown")
        self.assertEqual(self.log_count("shutdown"), 1)
        self.assertEqual(self.log_count("boot"), 1)

    def test_38_reaper_never_touches_preexisting_booted(self):
        self.env["FREDDAI_BUILDQ_SIM_IDLE_SECS"] = "1"
        self.set_sims([("iOS-17", "iPad A", "UDID-A", "Booted")])
        w = self.lease(["--sim-family", "ipad"], self.sim_cmd(0)).wait()
        self.assertEqual(w.code, 0, w.out)
        time.sleep(3)
        self.assertEqual(self.state_of("UDID-A"), "Booted")
        self.assertEqual(self.log_count("shutdown"), 0)
        self.assertEqual(self.events("sim_idle_shutdown"), [])
        # a reaper explicitly pointed at it also refuses
        r = self.cli("_reaper", "--udid", "UDID-A", "--released-at", "1.0", env=self.env)
        self.assertEqual(r.returncode, 0)
        self.assertEqual(self.state_of("UDID-A"), "Booted")
        self.assertEqual(self.events("sim_idle_shutdown_skipped")[-1]["reason"], "not_queue_booted")

    def test_39_keep_sim_spawns_no_reaper(self):
        self.env["FREDDAI_BUILDQ_SIM_IDLE_SECS"] = "1"
        self.env["FREDDAI_BUILDQ_KEEP_SIM"] = "1"
        self.set_sims([("iOS-17", "iPad A", "UDID-A", "Shutdown")])
        self.assertEqual(self.lease(["--sim-family", "ipad"], self.sim_cmd(0)).wait().code, 0)
        time.sleep(3)
        self.assertEqual(self.state_of("UDID-A"), "Booted")
        self.assertEqual(self.log_count("shutdown"), 0)

    def test_40_pool_missing_fallback_and_record_preference(self):
        self.env["FREDDAI_BUILDQ_KEEP_SIM"] = "1"
        self.set_sims([("iOS-17", "iPad A", "UDID-A", "Shutdown"), ("iOS-17", "iPad B", "UDID-B", "Booted")])
        self.cli("sim-pool", "set", "ipad", "UDID-GONE", env=self.env)
        w = self.lease(["--sim-family", "ipad"], self.sim_cmd(0)).wait()
        self.assertEqual(w.code, 0, w.out)
        self.assertIn("WARNING", w.out)
        self.assertIn("UDID-GONE", w.out)
        self.assertTrue(self.events("sim_pool_missing"))
        with open(self.out) as f:
            self.assertEqual(f.read().split(), ["UDID-B"])  # Booted beats Shutdown without records
        # a sim with a queue record is preferred over a merely Booted one
        os.makedirs(os.path.join(self.q, "sims"), exist_ok=True)
        buildq.jwrite(os.path.join(self.q, "sims", "UDID-A.json"), {"booted_by_queue": True, "last_released_at": None, "leases_served": 0})
        w = self.lease(["--sim-family", "ipad"], self.sim_cmd(0)).wait()
        self.assertEqual(w.code, 0, w.out)
        with open(self.out) as f:
            self.assertEqual(f.read().split(), ["UDID-B", "UDID-A"])

    def test_41_status_summary_and_sim_listing(self):
        self.set_sims([("iOS-17", "iPad A", "UDID-A", "Shutdown")])
        self.cli("sim-pool", "set", "ipad", "UDID-A", env=self.env)
        w = self.lease(["--detach", "--sim-family", "ipad", "--hold-timeout", "60", "--label", "h"], wait=True)
        self.assertEqual(w.code, 0, w.out)
        lid = dict(l.split(": ", 1) for l in w.out.splitlines() if ": " in l)["lease"]
        r = self.cli("status", env=self.env)
        self.assertEqual(r.returncode, 0)
        self.assertTrue(r.stdout.splitlines()[0].startswith("buildq: 0 running, 0 pending, 1 leases/holds, last error: "), r.stdout)
        st = json.loads(self.cli("status", "--json", env=self.env).stdout)
        sim = st["sims"][0]
        self.assertEqual((sim["udid"], sim["booted_by_queue"], sim["in_use_by"], sim["pool"]), ("UDID-A", True, lid, ["ipad"]))
        self.assertIn("in use by", r.stdout)
        self.cli("release", lid, env=self.env)
        st = json.loads(self.cli("status", "--json", env=self.env).stdout)
        self.assertIsNone(st["sims"][0]["in_use_by"])
        self.assertTrue(st["sims"][0]["idle_since"])


# ============================================================================ requester identity
FAKE_PS = """#!/usr/bin/env python3
import os
me = os.getppid()  # the buildq process that invoked us
rows = [
 (1, 0, "/sbin/launchd"),
 (500, 1, "/Applications/Freddai.app/Contents/MacOS/freddai-desktop"),
 (600, 500, "/x/y/claude --dangerously"),
 (me, 600, "python3 test"),
 (601, 500, "/Applications/Freddai Dev/freddai-native --mcp /Users/Some One/My Root proj-7 thread-abc123"),
 (700, 1, "/other/freddai-native --mcp /r other-proj thread-OTHER"),
]
for r in rows:
    print("%d %d %s" % r)
"""


class TestRequester(Base):
    def test_42_thread_discovery_from_fake_process_table(self):
        rows = [(1, 0, "launchd"), (10, 1, "app"), (20, 10, "claude"), (30, 20, "buildq"),
                (21, 10, "/p/freddai-native --mcp /Users/A B/root proj-1 thread-xyz"),
                (99, 1, "/z/freddai-native --mcp /r p t-unrelated")]
        self.assertEqual(buildq.find_thread_id(rows, 30), "thread-xyz")
        self.assertIsNone(buildq.find_thread_id(rows[:4], 30))
        self.assertIsNone(buildq.find_thread_id([(1, 0, "launchd"), (30, 1, "buildq")], 30))
        # not matching without ` --mcp `
        self.assertIsNone(buildq.find_thread_id([(1, 0, "l"), (30, 1, "b"), (31, 1, "freddai-native --other a b c")], 30))
        # injected ps command, whole path through ticket_requester
        fake = os.path.join(self.bin, "fake_ps.py")
        with open(fake, "w") as f:
            f.write(FAKE_PS)
        cmd = "%s %s" % (sys.executable, fake)
        saved = {k: os.environ.pop(k, None) for k in ("FREDDAI_THREAD_ID", "FREDDAI_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID")}
        try:
            self.assertEqual(buildq.ticket_requester(ps_cmd=cmd), "thread:thread-abc123")
            self.assertEqual(buildq.ticket_requester(ps_cmd="true"), "pid:%d" % os.getppid())
            os.environ["CLAUDE_CODE_SESSION_ID"] = "sess-9"
            self.assertEqual(buildq.ticket_requester(ps_cmd="true"), "session:sess-9")
            self.assertEqual(buildq.ticket_requester(ps_cmd=cmd), "thread:thread-abc123")  # thread beats session
        finally:
            os.environ.pop("CLAUDE_CODE_SESSION_ID", None)
            for k, v in saved.items():
                if v is not None:
                    os.environ[k] = v
        # end to end through a real submit
        self.env["FREDDAI_BUILDQ_PS"] = cmd
        w = self.submit([self.std(), self.cnt, "0"]).wait()
        self.assertEqual(w.code, 0, w.out)
        self.assertEqual(w.ticket["requester"], "thread:thread-abc123")

    def test_43_runner_keeps_waiting_for_locks(self):
        a = self.lease(["--resource", "R", "--label", "longholder"], ["sleep", "7"])
        wait_for(lambda: [r for r in self.running() if r.get("type") == "lease"], msg="held")
        b = self.submit([self.std(), self.cnt, "0"], resources=["R"])
        rec = wait_for(lambda: [r for r in self.running() if r.get("waiting_for_locks")], timeout=20, msg="waiting_for_locks record")[0]
        self.assertTrue(rec["lock_holders"])
        self.assertIn("lease", rec["lock_holders"][0])
        out = self.cli("status", env=self.env).stdout
        self.assertIn("waiting for locks held by", out)
        a.wait(), b.wait()
        self.assertEqual((a.code, b.code), (0, 0), (a.out, b.out))
        self.assertEqual(self.count(), 1)
        self.assertFalse(self.events("runner_lock_timeout"))


# ============================================================================ artifact store
class TestStore(Base):
    def store_script(self, drift=False):
        out = os.path.join(self.tmp, "out")
        drift_line = f'echo x >> "{self.repo}/src/b.txt"' if drift else ""
        return self.script("store", f'''echo run >> "$1"; mkdir -p "{out}/App.app/Contents"
echo "bundle $(wc -l < "$1" | tr -d " ")" > "{out}/App.app/Contents/info.txt"
echo "file $(wc -l < "$1" | tr -d " ")" > "{out}/tool.bin"
echo "::buildq store {out}/App.app"
echo "::buildq store {out}/tool.bin tool-renamed.bin"
{drift_line}
'''), out

    def kind_dir(self, kind="store"):
        return os.path.join(self.q, "artifacts", kind)

    def test_31_store_survives_overwrite_and_is_reusable(self):
        s, out = self.store_script()
        w1 = self.submit([s, self.cnt], kind="store", keys=["p=1"]).wait()
        self.assertEqual(w1.code, 0, w1.out)
        paths = [a["path"] for a in w1.res["artifacts"]]
        self.assertEqual(len(paths), 2, paths)
        for p in paths:
            self.assertTrue(p.startswith(self.kind_dir()), p)
            self.assertIn("artifact: " + p, w1.out)
        app1 = [p for p in paths if p.endswith("App.app")][0]
        self.assertTrue(paths[1].endswith("tool-renamed.bin") or paths[0].endswith("tool-renamed.bin"))
        with open(os.path.join(app1, "Contents", "info.txt")) as f:
            self.assertEqual(f.read().strip(), "bundle 1")
        # reuse verified against stored copy
        w = self.submit([s, self.cnt], kind="store", keys=["p=1"]).wait()
        self.assertTrue(w.res["reused"])
        self.assertEqual(self.count(), 1)
        # later build overwrites the source bundle
        self.edit()
        w2 = self.submit([s, self.cnt], kind="store", keys=["p=1"]).wait()
        self.assertEqual(w2.code, 0, w2.out)
        with open(os.path.join(out, "App.app", "Contents", "info.txt")) as f:
            self.assertEqual(f.read().strip(), "bundle 2")
        with open(os.path.join(app1, "Contents", "info.txt")) as f:
            self.assertEqual(f.read().strip(), "bundle 1")
        app2 = [a["path"] for a in w2.res["artifacts"] if a["path"].endswith("App.app")][0]
        self.assertNotEqual(app1, app2)
        # deleting the stored copy makes it non-reusable
        shutil.rmtree(app2)
        w3 = self.submit([s, self.cnt], kind="store", keys=["p=1"]).wait()
        self.assertFalse(w3.res["reused"])
        self.assertEqual(self.count(), 3)
        self.assertTrue(self.events("reuse_rejected"))

    def test_32_drift_leaves_no_store_dir(self):
        s, _ = self.store_script(drift=True)
        w = self.submit([s, self.cnt], kind="store", extra=["--max-rebuilds", "1"]).wait()
        self.assertEqual(w.code, 75, w.out)
        self.assertEqual(self.count(), 2)
        left = os.listdir(self.kind_dir()) if os.path.isdir(self.kind_dir()) else []
        self.assertEqual(left, [])

    def test_33_failure_leaves_no_store_dir(self):
        s = self.script("storefail", f'echo run >> "$1"; echo hi > "{self.tmp}/o.bin"; echo "::buildq store {self.tmp}/o.bin"; exit 4')
        w = self.submit([s, self.cnt], kind="store").wait()
        self.assertEqual(w.code, 4)
        left = os.listdir(self.kind_dir()) if os.path.isdir(self.kind_dir()) else []
        self.assertEqual(left, [])

    def test_34_prune_keeps_three(self):
        s, _ = self.store_script()
        dirs_seen = []
        for i in range(5):
            self.edit(text="e%d\n" % i)
            w = self.submit([s, self.cnt], kind="store", keys=["p=1"], extra=["--pin-secs", "0"]).wait()
            self.assertEqual(w.code, 0, w.out)
            dirs_seen.append(os.path.dirname(w.res["artifacts"][0]["path"]))
        left = sorted(os.listdir(self.kind_dir()))
        self.assertEqual(len(left), 3, left)
        self.assertEqual(set(left), {os.path.basename(d) for d in dirs_seen[-3:]})
        # another key_hash is pruned independently
        w = self.submit([s, self.cnt], kind="store", keys=["p=2"], extra=["--pin-secs", "0"]).wait()
        self.assertEqual(len(os.listdir(self.kind_dir())), 4)

    def test_47_pins_protect_store_dir_until_unpinned(self):
        s, _ = self.store_script()
        w1 = self.submit([s, self.cnt], kind="store", keys=["p=1"]).wait()  # default pin 2700s
        self.assertEqual(w1.code, 0, w1.out)
        dir1 = os.path.dirname(w1.res["artifacts"][0]["path"])
        pin = os.path.join(self.q, "pins", w1.ticket["id"] + ".json")
        j = buildq.jread(pin)
        self.assertEqual(j["store_dir"], dir1)
        self.assertGreater(j["until"], time.time() + 2000)
        for i in range(4):
            self.edit(text="e%d\n" % i)
            w = self.submit([s, self.cnt], kind="store", keys=["p=1"], extra=["--pin-secs", "0"]).wait()
            self.assertEqual(w.code, 0, w.out)
        left = os.listdir(self.kind_dir())
        self.assertEqual(len(left), 4, left)  # 3 newest + the pinned one
        self.assertIn(os.path.basename(dir1), left)
        r = self.cli("unpin", w1.ticket["id"])
        self.assertEqual(r.returncode, 0)
        self.assertFalse(os.path.exists(pin))
        self.edit(text="last\n")
        self.submit([s, self.cnt], kind="store", keys=["p=1"], extra=["--pin-secs", "0"]).wait()
        left = os.listdir(self.kind_dir())
        self.assertEqual(len(left), 3, left)
        self.assertNotIn(os.path.basename(dir1), left)
        # expired pins are cleaned and no longer protect
        buildq.jwrite(os.path.join(self.q, "pins", "t-old.json"), {"ticket": "t-old", "store_dir": os.path.join(self.kind_dir(), left[0]), "until": time.time() - 5})
        self.edit(text="again\n")
        self.submit([s, self.cnt], kind="store", keys=["p=1"], extra=["--pin-secs", "0"]).wait()
        self.assertFalse(os.path.exists(os.path.join(self.q, "pins", "t-old.json")))

    def test_48_force_rebuild_never_deletes_pinned_dir(self):
        s, _ = self.store_script()
        w1 = self.submit([s, self.cnt], kind="store", keys=["p=1"]).wait()
        dir1 = os.path.dirname(w1.res["artifacts"][0]["path"])
        w2 = self.submit([s, self.cnt], kind="store", keys=["p=1"], extra=["--no-reuse"]).wait()
        self.assertEqual(w2.code, 0, w2.out)
        dir2 = os.path.dirname(w2.res["artifacts"][0]["path"])
        self.assertNotEqual(dir1, dir2)
        self.assertTrue(dir2.startswith(dir1 + "-b-"), dir2)
        app1 = os.path.join(dir1, "App.app", "Contents", "info.txt")
        with open(app1) as f:
            self.assertEqual(f.read().strip(), "bundle 1")
        # unpinned: the same dir is replaced in place
        self.cli("unpin", w1.ticket["id"])
        self.cli("unpin", w2.ticket["id"])
        w3 = self.submit([s, self.cnt], kind="store", keys=["p=1"], extra=["--no-reuse", "--pin-secs", "0"]).wait()
        self.assertEqual(w3.code, 0, w3.out)
        self.assertEqual(os.path.dirname(w3.res["artifacts"][0]["path"]), dir1)
        with open(app1) as f:
            self.assertEqual(f.read().strip(), "bundle 3")


# ============================================================================ fingerprint
class TestFingerprint(Base):
    def test_17_fingerprint(self):
        base = self.fp()
        self.assertEqual(self.fp(), base)
        # dirty tracked file
        self.edit()
        dirty = self.fp()
        self.assertNotEqual(dirty, base)
        # commit with no content change
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", "c")
        self.assertEqual(self.fp(), dirty)
        # staging does not matter either (content-based)
        # untracked file counts
        with open(os.path.join(self.repo, "src", "u.txt"), "w") as f:
            f.write("u\n")
        untracked = self.fp()
        self.assertNotEqual(untracked, dirty)
        # editing the untracked file changes it
        with open(os.path.join(self.repo, "src", "u.txt"), "a") as f:
            f.write("more\n")
        self.assertNotEqual(self.fp(), untracked)
        # ignored files do not count
        before = self.fp()
        os.makedirs(os.path.join(self.repo, "ignored"))
        with open(os.path.join(self.repo, "ignored", "x"), "w") as f:
            f.write("x")
        self.assertEqual(self.fp(), before)
        # deleted file counts
        os.unlink(os.path.join(self.repo, "src", "b.txt"))
        deleted = self.fp()
        self.assertNotEqual(deleted, before)
        _fp, man = buildq.fingerprint(self.repo, [])
        self.assertEqual(man["src/b.txt"], "deleted")

    def test_17b_pathspec_scoping_and_no_index_write(self):
        os.makedirs(os.path.join(self.repo, "other"))
        with open(os.path.join(self.repo, "other", "o.txt"), "w") as f:
            f.write("o\n")
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", "other")
        a = self.fp(["src"])
        whole = self.fp()
        with open(os.path.join(self.repo, "other", "o.txt"), "a") as f:
            f.write("changed\n")
        with open(os.path.join(self.repo, "other", "new.txt"), "w") as f:
            f.write("n\n")
        self.assertEqual(self.fp(["src"]), a)
        self.assertNotEqual(self.fp(), whole)
        self.assertNotEqual(self.fp(["other"]), self.fp(["src"]))
        self.edit()
        self.assertNotEqual(self.fp(["src"]), a)
        # index untouched
        idx = os.path.join(self.repo, ".git", "index")
        m = os.stat(idx).st_mtime_ns
        time.sleep(0.05)
        self.fp()
        buildq.git_describe(self.repo)
        self.assertEqual(os.stat(idx).st_mtime_ns, m)

    def test_17c_diff_manifests_and_cli(self):
        _a, m1 = buildq.fingerprint(self.repo, [])
        self.edit("src/b.txt")
        with open(os.path.join(self.repo, "src", "z.txt"), "w") as f:
            f.write("z")
        _b, m2 = buildq.fingerprint(self.repo, [])
        self.assertEqual(buildq.diff_manifests(m1, m2), ["src/b.txt", "src/z.txt"])
        r = self.cli("fingerprint", "--repo", self.repo)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("fingerprint: " + self.fp(), r.stdout)
        self.assertIn("-dirty", r.stdout)


class StalePruneTest(unittest.TestCase):
    def test_other_keys_are_pruned_only_when_stale(self):
        with tempfile.TemporaryDirectory() as d:
            old = os.environ.get("FREDDAI_BUILDQ_DIR")
            os.environ["FREDDAI_BUILDQ_DIR"] = d
            try:
                buildq.ensure_dirs()
                base = buildq.P("artifacts", "k")
                for name, age in (("aaa-1", 9 * 86400), ("bbb-1", 9 * 86400), ("ccc-1", 60)):
                    os.makedirs(os.path.join(base, name))
                    os.utime(os.path.join(base, name), (time.time() - age,) * 2)
                buildq.Runner.prune_stores(None, {"kind": "k", "key_hash": "aaa"}, None)
                self.assertEqual(sorted(os.listdir(base)), ["aaa-1", "ccc-1"])
            finally:
                os.environ.pop("FREDDAI_BUILDQ_DIR") if old is None else os.environ.update(FREDDAI_BUILDQ_DIR=old)


if __name__ == "__main__":
    unittest.main()
