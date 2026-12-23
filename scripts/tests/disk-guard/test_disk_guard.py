#!/usr/bin/env python3
"""python3 scripts/tests/disk-guard/test_disk_guard.py. Only touches its own temp dir."""
import fcntl
import importlib.util
import os
import random
import subprocess
import sys
import tempfile
import time
import unittest

PATH = os.path.abspath(os.path.join(os.path.dirname(__file__), "../../disk-guard.py"))
spec = importlib.util.spec_from_file_location("disk_guard", PATH)
g = importlib.util.module_from_spec(spec)
spec.loader.exec_module(g)


class Guard(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.TemporaryDirectory()
        self.r = os.path.realpath(self.d.name)
        g.LOG, g.TMP_ROOT, g.APP_ROOT, g.TARGETS = self.r + "/log", self.r + "/tmp", self.r + "/app", [self.r + "/target"]
        os.makedirs(g.TMP_ROOT)
        g.log = lambda *a, **k: self.events.append((a, k))
        self.events = []

    def tearDown(self):
        self.d.cleanup()

    def put(self, rel, age, data=b"x" * 5000):
        p = os.path.join(self.r, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "wb") as f:
            f.write(data)
        t = time.time() - age
        os.utime(p, (t, t))
        while (p := os.path.dirname(p)) != self.r:
            os.utime(p, (t, t))
        return os.path.join(self.r, rel)

    def build(self, name, age):
        self.put("tmp/%s/dd/Build/Products/R/A.app/A" % name, age)
        self.put("tmp/%s/out.log" % name, age)
        return self.put("tmp/%s/dd/Build/Intermediates.noindex/x.o" % name, age)

    def test_tmp_removes_only_idle_intermediates_and_repeats_cleanly(self):
        old, new, used = self.build("old", 9e4), self.build("new", 60), self.build("used", 9e4)
        stray = self.put("tmp/mine/Intermediates.noindex/keep", 9e4)
        self.assertGreater(g.clean_tmp({used}), 0)
        self.assertFalse(os.path.exists(old))
        for p in (new, used, stray, self.r + "/tmp/old/out.log", self.r + "/tmp/old/dd/Build/Products/R/A.app/A"):
            self.assertTrue(os.path.exists(p), p)
        self.assertEqual(g.clean_tmp({used}), 0)

    def test_repeated_builds_stay_bounded(self):
        for i in range(8):
            self.build("lc%d" % i, 9e4 if i < 7 else 60)
            g.clean_tmp(set())
        left = [dp for dp, _, _ in os.walk(g.TMP_ROOT) if dp.endswith("Intermediates.noindex")]
        self.assertEqual(len(left), 1)

    def cargo(self):
        self.put("target/debug/.cargo-lock", 9e5, b"")
        return (self.put("target/debug/incremental/a-1/s", 9e5), self.put("target/debug/incremental/b-1/s", 7200),
                self.put("target/debug/deps/c.1.rcgu.o", 9e5), self.put("target/debug/deps/libc.rlib", 9e5))

    def test_cargo_idle_units_and_object_files(self):
        a, b, o, lib = self.cargo()
        g.clean_cargo(set())
        self.assertEqual([os.path.exists(p) for p in (a, b, o, lib)], [False, True, False, True])

    def test_cargo_cap_drops_oldest_but_not_fresh(self):
        self.cargo()
        fresh = self.put("target/debug/incremental/d-1/s", 5)
        cap, g.INCR_CAP = g.INCR_CAP, 1
        try:
            g.clean_cargo(set())
        finally:
            g.INCR_CAP = cap
        self.assertEqual(os.listdir(self.r + "/target/debug/incremental"), ["d-1"])
        self.assertTrue(os.path.exists(fresh))

    def test_cargo_lock_held_skips(self):
        a, *_ = self.cargo()
        with open(self.r + "/target/debug/.cargo-lock", "r+") as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            g.clean_cargo(set())
        self.assertTrue(os.path.exists(a))

    def test_denied_target_is_reported(self):
        self.cargo()
        os.chmod(self.r + "/target", 0)
        try:
            g.clean_cargo(set())
        finally:
            os.chmod(self.r + "/target", 0o700)
        self.assertEqual(self.events[0][0][0], "no_access")

    def test_transcripts_identical_searchable_appendable(self):
        data = b"".join(b'{"n":%d,"text":"needle %d"}\n' % (i, random.randrange(10**9)) for i in range(40000))
        old = self.put("app/accounts/a/projects/p/s.jsonl", 9e5, data)
        new, used = (self.put("app/accounts/a/projects/p/%s.jsonl" % n, a, data) for n, a in (("new", 60), ("used", 9e5)))
        st = os.stat(old)
        self.assertGreater(g.compress_transcripts({used}), 0)
        now = os.stat(old)
        self.assertLess(now.st_blocks, st.st_blocks)
        self.assertEqual((now.st_size, now.st_mtime_ns, now.st_mode), (st.st_size, st.st_mtime_ns, st.st_mode))
        with open(old, "rb") as f:
            self.assertEqual(f.read(), data)
        self.assertEqual(subprocess.run(["/usr/bin/grep", "-c", "needle", old], capture_output=True, text=True).stdout.strip(), "40000")
        self.assertEqual([os.stat(p).st_flags for p in (new, used)], [0, 0])
        self.assertEqual(g.compress_transcripts({used}), 0)
        with open(old, "ab") as f:
            f.write(b"more\n")
        with open(old, "rb") as f:
            self.assertEqual(f.read(), data + b"more\n")
        self.assertEqual(sorted(os.listdir(os.path.dirname(old))), ["new.jsonl", "s.jsonl", "used.jsonl"])

    def test_installer_keeps_one_marked_rollback_copy(self):
        src = open(os.path.join(os.path.dirname(PATH), "install-macos.sh")).read()
        code = src[src.index("(backup.parent/'.freddai-install-backup').touch()"):src.index("subprocess", src.index("shutil.rmtree(old"))]
        code = code.split("# Report each running")[0]
        self.put("T/freddai-install-backup-unmarked/Freddai.app/x", 9e5)
        for i in range(3):
            self.put("T/freddai-install-backup-%d/Freddai.app/x" % i, 0)
            script = "import subprocess, shutil\nfrom pathlib import Path\nbackup=Path(%r)\n" % (self.r + "/T/freddai-install-backup-%d/Freddai.app" % i)
            subprocess.run([sys.executable, "-c", script + code], check=True, capture_output=True)
        self.assertEqual(sorted(os.listdir(self.r + "/T")), ["freddai-install-backup-2", "freddai-install-backup-unmarked"])

    def test_require_refuses_when_low(self):
        env = {**os.environ, "FREDDAI_GUARD_TMP": g.TMP_ROOT, "FREDDAI_GUARD_TARGETS": self.r + "/none", "FREDDAI_GUARD_LOG": self.r + "/l"}
        run = lambda gb: subprocess.run([sys.executable, PATH, "require", "--gb", "12"], env={**env, "FREDDAI_GUARD_FREE_GB": gb}, capture_output=True).returncode
        self.assertEqual((run("5"), run("50")), (75, 0))


if __name__ == "__main__":
    unittest.main()
