#!/usr/bin/env python3
"""Bounded cleanup of rebuildable output, transparent transcript compression and low-space checks. See docs/disk-guard.md.

  disk-guard.py tmp          Xcode Build/Intermediates.noindex in /private/tmp, idle 6 h. Nothing else in there.
  disk-guard.py cargo        stale incremental caches and leftover .rcgu.o files in the known Rust targets.
  disk-guard.py transcripts  APFS-compress transcripts idle 8 days. Readers and writers see ordinary files.
  disk-guard.py require --gb N   exit 75 when less than N GiB is free, after trying tmp + cargo.
  disk-guard.py hourly       launchd entry: tmp, transcripts once a day, notification when space is low.

Never removes apps, Xcode projects, logs, recordings, transcripts or anything a process has open.
launchd jobs cannot read ~/Documents (macOS privacy), so `cargo` must run from Freddai or a terminal: buildq calls it.
"""
import argparse
import ctypes
import fcntl
import hashlib
import json
import os
import shutil
import stat
import struct
import subprocess
import sys
import time

GIB = 1 << 30
HOME = os.path.expanduser("~")
TMP_ROOT = os.environ.get("FREDDAI_GUARD_TMP", "/private/tmp")
APP_ROOT = os.environ.get("FREDDAI_GUARD_APP", HOME + "/Library/Application Support/com.freddai.desktop")
LOG = os.environ.get("FREDDAI_GUARD_LOG", HOME + "/Library/Logs/disk-guard.jsonl")
TARGETS = [p for p in os.environ.get("FREDDAI_GUARD_TARGETS", ":".join(HOME + "/Documents/code/" + p for p in (
    "freddai/target", "tally-studio/Apps/Studio/target", "scout/target"))).split(":") if p]
TMP_IDLE = 6 * 3600
INCR_IDLE = 2 * 86400
INCR_CAP = 6 * GIB
FRESH = 3600           # never touch anything written in the last hour
COLD = 8 * 86400
WARN_GB = 40


def log(ev, **kw):
    line = json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "event": ev, **kw})
    print(line, flush=True)
    try:
        if os.path.exists(LOG) and os.path.getsize(LOG) > 2 << 20:
            os.replace(LOG, LOG + ".1")
        with open(LOG, "a") as f:
            f.write(line + "\n")
    except OSError as e:
        print("disk-guard: cannot write log: %s" % e, file=sys.stderr)


def free_bytes():
    fake = os.environ.get("FREDDAI_GUARD_FREE_GB")
    return int(float(fake) * GIB) if fake else shutil.disk_usage(HOME).free


def open_paths():
    r = subprocess.run(["/usr/sbin/lsof", "-n", "-P", "-u", str(os.getuid()), "-Fn"], capture_output=True, text=True, errors="replace")
    paths = {x[1:] for x in r.stdout.splitlines() if x.startswith("n/")}
    if not paths:
        raise RuntimeError("lsof returned nothing; refusing to guess what is open")
    return paths | {"/private" + p for p in paths if p.startswith(("/tmp/", "/var/"))}


def usage(path):
    """(allocated bytes, newest mtime) of a tree, without following links."""
    st = os.lstat(path)
    size, newest = st.st_blocks * 512, st.st_mtime
    def fail(e):
        raise e
    for dp, dn, fn in os.walk(path, onerror=fail):
        for n in dn + fn:
            s = os.lstat(os.path.join(dp, n))
            size += s.st_blocks * 512
            newest = max(newest, s.st_mtime)
    return size, newest


def remove(path, opened, idle, why):
    """Remove one generated directory if it is idle and unused. Returns bytes freed."""
    try:
        if os.path.islink(path) or os.path.realpath(path) != path:
            return 0
        size, newest = usage(path)
        if time.time() - newest < idle or any(o == path or o.startswith(path + "/") for o in opened):
            return 0
        shutil.rmtree(path)
    except OSError as e:
        log("remove_failed", path=path, error=str(e))
        return 0
    log("removed", path=path, bytes=size, why=why)
    return size


def clean_tmp(opened):
    freed = 0
    for dp, dn, _ in os.walk(TMP_ROOT):
        depth = dp[len(TMP_ROOT):].count("/")
        if os.path.basename(dp) == "Build" and "Intermediates.noindex" in dn and "Products" in dn:
            freed += remove(os.path.join(dp, "Intermediates.noindex"), opened, TMP_IDLE, "xcode intermediates")
        dn[:] = [] if depth >= 8 else [d for d in dn if d not in ("node_modules", "Intermediates.noindex", ".git")
                                       and not d.endswith((".app", ".xcresult", ".framework"))]
    return freed


def clean_cargo(opened):
    freed = 0
    for target in TARGETS:
        try:
            names = os.listdir(target)
        except FileNotFoundError:
            continue
        except PermissionError as e:
            # Must be loud: the first cleanup job reported success for weeks while macOS denied it access.
            log("no_access", path=target, error=str(e))
            continue
        profiles = [os.path.join(target, n) for n in names] + [os.path.join(target, n, "debug") for n in names]
        for prof in profiles:
            incr, deps, lock = (os.path.join(prof, n) for n in ("incremental", "deps", ".cargo-lock"))
            if not (os.path.isdir(incr) and os.path.isfile(lock)):
                continue
            with open(lock, "r+") as lf:
                try:
                    fcntl.flock(lf, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except OSError:
                    log("cargo_busy", path=prof)
                    continue
                freed += clean_profile(incr, deps, opened)
    return freed


def clean_profile(incr, deps, opened):
    freed, units = 0, []
    for n in os.listdir(incr):
        p = os.path.join(incr, n)
        if os.path.isdir(p) and not os.path.islink(p):
            units.append((*usage(p), p))
    units.sort(key=lambda u: u[1])
    total = sum(u[0] for u in units)
    for size, newest, p in units:
        old = time.time() - newest > INCR_IDLE
        if old or total > INCR_CAP:
            got = remove(p, opened, FRESH, "incremental idle" if old else "incremental over cap")
            total -= size if got else 0
            freed += got
    n = got = 0
    if os.path.isdir(deps):
        for e in os.scandir(deps):
            if e.name.endswith(".rcgu.o") and e.is_file(follow_symlinks=False):
                s = e.stat()
                if time.time() - s.st_mtime > 3 * 86400:
                    os.unlink(e.path)
                    n, got = n + 1, got + s.st_blocks * 512
    if n:
        log("removed", path=deps + "/*.rcgu.o", files=n, bytes=got, why="leftover object files")
    return freed + got


# ---- transparent compression (decmpfs type 12: LZFSE, 64 KiB chunks in the resource fork)
class Skip(Exception):
    pass


def _libs():
    c = ctypes.CDLL(None, use_errno=True)
    z = ctypes.CDLL("/usr/lib/libcompression.dylib")
    z.compression_encode_buffer.restype = ctypes.c_size_t
    z.compression_encode_buffer.argtypes = [ctypes.c_char_p, ctypes.c_size_t, ctypes.c_char_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_int]
    c.fsetxattr.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_size_t, ctypes.c_uint32, ctypes.c_int]
    return c, z


def sha(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while d := f.read(1 << 20):
            h.update(d)
    return h.digest()


def compress(path, libs):
    """Replace path with an identical, transparently compressed file. Returns bytes saved."""
    c, z = libs
    before = os.lstat(path)
    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_flags or before.st_blocks <= 8:
        raise Skip
    buf, blocks, h = ctypes.create_string_buffer(1 << 17), [], hashlib.sha256()
    with open(path, "rb") as f:
        while d := f.read(1 << 16):
            h.update(d)
            k = z.compression_encode_buffer(buf, len(buf), d, len(d), None, 0x801)
            if not k or k >= len(d):
                raise Skip
            blocks.append(buf.raw[:k])
    off = [(len(blocks) + 1) * 4]
    for b in blocks:
        off.append(off[-1] + len(b))
    if off[-1] + 8192 > before.st_blocks * 512:
        raise Skip
    fork = struct.pack("<%dI" % len(off), *off) + b"".join(blocks)
    tmp = os.path.join(os.path.dirname(path), ".disk-guard-%d.tmp" % os.getpid())
    try:
        fd = os.open(tmp, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            for name, val in ((b"com.apple.ResourceFork", fork), (b"com.apple.decmpfs", struct.pack("<IIQ", 0x636d7066, 12, before.st_size))):
                if c.fsetxattr(fd, name, val, len(val), 0, 0x20):
                    raise OSError(ctypes.get_errno(), "fsetxattr")
        finally:
            os.close(fd)
        os.chmod(tmp, stat.S_IMODE(before.st_mode))
        os.chflags(tmp, 0x20)
        os.utime(tmp, ns=(before.st_atime_ns, before.st_mtime_ns))
        after = os.lstat(tmp)
        if after.st_size != before.st_size or sha(tmp) != h.digest():
            raise OSError("verification failed")
        now = os.lstat(path)
        if (now.st_ino, now.st_size, now.st_mtime_ns) != (before.st_ino, before.st_size, before.st_mtime_ns):
            raise Skip
        os.rename(tmp, path)
        return (before.st_blocks - after.st_blocks) * 512
    finally:
        if os.path.lexists(tmp):
            os.unlink(tmp)


def compress_transcripts(opened, budget=1500):
    libs, saved, n, failed, start = _libs(), 0, 0, 0, time.time()
    for sub in ("projects", "sessions"):
        for acct in sorted(os.listdir(APP_ROOT + "/accounts")):
            for dp, _, fn in os.walk(os.path.join(APP_ROOT, "accounts", acct, sub)):
                for name in fn:
                    p = os.path.join(dp, name)
                    if time.time() - start > budget:
                        log("transcripts", files=n, saved=saved, failed=failed, complete=False)
                        return saved
                    try:
                        if not name.endswith(".jsonl") or time.time() - os.lstat(p).st_mtime < COLD or p in opened:
                            continue
                        saved += compress(p, libs)
                        n += 1
                    except (Skip, FileNotFoundError):
                        pass
                    except OSError as e:
                        failed += 1
                        log("compress_failed", path=p, error=str(e))
                        if failed > 20:
                            raise RuntimeError("too many compression failures, stopped")
    log("transcripts", files=n, saved=saved, failed=failed, complete=True)
    return saved


def due(name, secs):
    p = LOG + "." + name
    if os.path.exists(p) and time.time() - os.path.getmtime(p) < secs:
        return False
    open(p, "w").close()
    return True


def biggest_tmp():
    out = subprocess.run(["/usr/bin/du", "-xkd1", TMP_ROOT], capture_output=True, text=True, errors="replace").stdout
    rows = [l.split("\t", 1) for l in out.splitlines()]
    rows = sorted(((int(k), p) for k, p in rows if p.rstrip("/") != TMP_ROOT), reverse=True)[:3]
    return ", ".join("%s %.0f GB" % (os.path.basename(p), k / (1 << 20)) for k, p in rows)


def hourly():
    opened = open_paths()
    clean_tmp(opened)
    if due("transcripts", 86400):
        compress_transcripts(opened)
    free = free_bytes() / GIB
    log("free", gib=round(free, 1))
    if free < WARN_GB and due("warned", 6 * 3600):
        text = "%.0f GB free. Largest temp folders: %s" % (free, biggest_tmp())
        log("low_space", text=text)
        subprocess.run(["/usr/bin/osascript", "-e", "on run a", "-e", 'display notification (item 1 of a) with title "Mac disk is getting full"', "-e", "end run", text])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("command", choices=["tmp", "cargo", "transcripts", "require", "hourly"])
    ap.add_argument("--gb", type=float, default=12)
    ap.add_argument("--budget", type=float, default=1500)
    a = ap.parse_args()
    if a.command == "hourly":
        hourly()
    elif a.command == "tmp":
        log("done", freed=clean_tmp(open_paths()))
    elif a.command == "cargo":
        log("done", freed=clean_cargo(open_paths()))
    elif a.command == "transcripts":
        compress_transcripts(open_paths(), a.budget)
    elif free_bytes() < a.gb * GIB:
        opened = open_paths()
        clean_tmp(opened)
        clean_cargo(opened)
        free = free_bytes() / GIB
        if free < a.gb:
            log("refused", free_gib=round(free, 1), need_gib=a.gb)
            print("disk-guard: only %.1f GiB free, %.0f GiB needed. Build not started." % (free, a.gb), file=sys.stderr)
            return 75
    return 0


if __name__ == "__main__":
    sys.exit(main())
