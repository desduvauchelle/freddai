#!/usr/bin/env python3
"""Is a Mac voice call live? Prints `live <id>`, `stale` or `none`; exit 0 only when live.

A fresh desktop or companion heartbeat identifies a live call even when debug recording is off.
Older clients may only have a debug marker. A stale heartbeat or marker never blocks.
FREDDAI_CALL_DEBUG_DIR selects a fixture directory and skips the real heartbeat files.
"""
import json, os, sys, time
from pathlib import Path

base = os.environ.get("FREDDAI_CALL_DEBUG_DIR") or os.path.expanduser("~/Library/Application Support/com.freddai.desktop/call-debug")


def main():
    if not os.environ.get("FREDDAI_CALL_DEBUG_DIR"):
        presence = Path(base).parent / "call-presence"
        epoch_ms = time.time() * 1000
        for path in presence.glob("*.json"):
            try:
                if json.loads(path.read_text())["expires_at_ms"] > epoch_ms:
                    print("live heartbeat")
                    return 0
            except (OSError, ValueError, KeyError, TypeError):
                continue
    try:
        with open(os.path.join(base, "ACTIVE")) as f:
            m = json.load(f)
        started_ms = float(m["started_ms"])
        sid = str(m["id"])
        if "/" in sid or sid in ("", ".", ".."):
            raise ValueError("bad session id")
    except Exception:
        print("none")
        return 1
    try:
        if time.time() * 1000 - started_ms > 3 * 3600 * 1000:
            raise OSError("marker too old")
        if time.time() - os.path.getmtime(os.path.join(base, sid, "events.jsonl")) > 120:
            raise OSError("events stale")
    except OSError:
        print("stale")
        return 1
    print("live " + sid)
    return 0


sys.exit(main())
