#!/bin/bash
# Runs every live computer-use harness against DISPOSABLE fixtures: background group first, then the foreground group (takes focus
# briefly, needs the person to be input-idle for ~2 s; it waits/retries). Usage: bash scripts/tests/computer-use-live-all.sh [helper-binary] [before-binary]
# Nothing is installed. Artefacts in /tmp/cu-live/. Exit status is non-zero if any harness failed.
set -u
cd "$(dirname "$0")/../.."
HELPER="${1:-$PWD/apps/native/computer-use/.build/Freddai Computer.app/Contents/MacOS/freddai-computer}"
BEFORE="${2:-/tmp/cu-before/cu-before}"
T=scripts/tests
mkdir -p /tmp/cu-live
swiftc -o /tmp/freddai-fixture $T/computer-use-fixture.swift || exit 2
swiftc -o /tmp/freddai-focus-state $T/computer-use-focus-state.swift || exit 2
swiftc -o /tmp/freddai-activate $T/computer-use-activate.swift || exit 2
swiftc -parse-as-library -o /tmp/cu-logic apps/native/computer-use/Logic.swift $T/computer-use-logic.swift || exit 2
START=$(/tmp/freddai-focus-state)
echo "frontmost at start: $START"
FAIL=0
run() { echo; echo "######## $*"; "$@" 2>&1 | grep -v '^{"event"'; local rc=${PIPESTATUS[0]}; [ $rc -ne 0 ] && { echo "!!!! exit $rc: $*"; FAIL=1; }; }
# --- background group (never takes focus)
run /tmp/cu-logic
run python3 $T/computer-use.py "$HELPER"
run python3 $T/computer-use-idle.py
/tmp/freddai-fixture --no-activate --large & FX=$!; sleep 2
run python3 $T/computer-use-background.py "$HELPER" --allow-human-motion
kill $FX 2>/dev/null
run python3 $T/computer-use-background-input.py "$HELPER" --allow-human-motion
run python3 $T/computer-use-live-suite.py "$HELPER"
[ -x "$BEFORE" ] && run python3 $T/computer-use-live-payload.py "$HELPER" "$BEFORE" || run python3 $T/computer-use-live-payload.py "$HELPER"
run python3 $T/computer-use-live-focus.py "$HELPER" K
# --- foreground group (takes focus briefly)
PREV=$(/tmp/freddai-focus-state | python3 -c "import sys,json;print(json.load(sys.stdin)['pid'])")
run python3 $T/computer-use-live-focus.py "$HELPER" KF L
/tmp/freddai-fixture & FX=$!; sleep 2.5
run python3 $T/computer-use-window.py "$HELPER"
kill $FX 2>/dev/null; sleep 1
run python3 $T/computer-use-restore.py "$HELPER" /tmp/freddai-fixture
pkill -f /tmp/freddai-fixture 2>/dev/null; sleep 1
NOW=$(/tmp/freddai-focus-state | python3 -c "import sys,json;print(json.load(sys.stdin)['pid'])")
echo; echo "frontmost pid before foreground group: $PREV, now: $NOW"
pgrep -fl freddai-fixture || echo "no fixture processes left"
# A fixture registered as a Dock app leaves a dead "Running in Background" Dock tile behind once it is killed, for as long as the
# agent that launched it keeps running (see the bottom of computer-use-fixture.swift). Fail loudly if that ever comes back.
if lsappinfo list | grep -A5 '"freddai-fixture"' | grep -q 'type="Foreground"'; then
  echo '!!!! freddai-fixture is registered as a Dock app (type="Foreground"): it leaves a stale Dock tile. Launch it without --regular.'; FAIL=1
else echo "no Dock-visible fixture registered"; fi
exit $FAIL
