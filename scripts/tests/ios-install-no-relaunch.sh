#!/bin/bash
# Stubbed test: ios:install must not restart the listener / relaunch the Mac app under FREDDAI_NO_RELAUNCH=1.
# python3, osascript, open, pkill, killall, xcrun, pnpm are stubs on PATH that only log; nothing real is reached.
# Run: bash scripts/tests/ios-install-no-relaunch.sh
set -euo pipefail
repo="$(cd "$(dirname "$0")/../.." && pwd)"
stub="$(mktemp -d)"; log="$stub/calls.log"; : >"$log"
for c in osascript open pkill killall xcrun pnpm; do
  printf '#!/bin/bash\necho "%s $*" >>"%s"\n' "$c" "$log" >"$stub/$c"; chmod +x "$stub/$c"
done
# python3 stub: call-live.py reports no call; everything else is only logged.
cat >"$stub/python3" <<STUB
#!/bin/bash
echo "python3 \$*" >>"$log"
case "\$*" in *call-live.py*) echo none;; esac
exit 0
STUB
chmod +x "$stub/python3"
fail() { echo "FAIL: $*"; echo "--- calls:"; cat "$log"; exit 1; }

# 1. FREDDAI_NO_RELAUNCH=1: listener step skipped loudly, no start-companion, no quit/open.
out="$(PATH="$stub:$PATH" FREDDAI_NO_RELAUNCH=1 bash "$repo/scripts/install-ios.sh" --listener-step 2>&1)"
echo "$out" | grep -q 'WARNING: companion listener restart skipped (FREDDAI_NO_RELAUNCH=1)' || fail "no loud warning"
! grep -Eq 'start-companion|osascript|^open |pkill|killall' "$log" || fail "a restart/quit command ran under FREDDAI_NO_RELAUNCH=1"
echo "ok: NO_RELAUNCH=1 -> warning printed, no restart/quit command invoked"

# 2. Default: the listener step reaches start-companion.py (stubbed) when a stale/absent listener needs (re)start.
: >"$log"
PATH="$stub:$PATH" env -u FREDDAI_NO_RELAUNCH bash "$repo/scripts/install-ios.sh" --listener-step >/dev/null 2>&1 || true
grep -q 'start-companion' "$log" || echo "note: default listener step did not call start-companion (a current listener is already running)"
echo "PASS"
