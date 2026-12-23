#!/bin/bash
# Navigation benchmark for the Freddai iOS companion on simulators (offline fixture app).
#   bash scripts/tests/nav-bench/run.sh <label> <iphone-udid> <ipad-udid>
# Writes docs/verification/nav-cache/<label>/<iphone|ipad>-<fast|realistic>/{recording.mp4,screenshots/,steps.jsonl,diag.log,timings.jsonl,summary.md}.
# Per latency profile it builds the fixture app once (VITE_COMPANION_FIXTURE_REAL_SHAPE=1 + VITE_COMPANION_FIXTURE_LATENCY),
# then per device: reinstall (cold, no cache), record the screen, run NavBenchUITests, pull the app's diag log, summarise.
# Env: NAVBENCH_PROFILES="fast realistic" (subset ok), NAVBENCH_SKIP_BUILD=1 (reuse output/ios-nav-bench/app-<profile>.app),
#      NAVBENCH_OUT=<dir> (override output root), NAVBENCH_ONLY_DEVICE=iphone|ipad.
# NAVBENCH_REAL_SHAPE=1 builds the 36-project/1567-thread fixture, but its threads carry NO messages (messages: [], messagesLoaded: false),
#      so a thread can never reach transcript content there; the default is the standard fixture (threads with transcripts).
# NAVBENCH_SCENARIO (default thread-sheet-stack): that fixture scenario strips transcripts from every thread except the one being opened,
#      like the real Mac snapshot, so opening a thread needs a (delayed) snapshot round trip. Without it the fixture ships all transcripts up front.
# Simulators must already exist; this script boots the two it is given and does NOT shut them down by itself unless
# NAVBENCH_SHUTDOWN=1 (then it shuts down only the ones it booted).
set -euo pipefail
label="${1:?usage: run.sh <label> <iphone-udid> <ipad-udid>}"; iphone="${2:?}"; ipad="${3:?}"
cd "$(dirname "$0")/../../.."
repo="$PWD"
# Resolve names or any-case UDIDs to canonical UDIDs: lease resources are keyed by the exact UDID.
resolve_sim() { # <name-or-udid> -> canonical UDID, or fail loudly if it does not match exactly one simulator
  xcrun simctl list devices -j | WANT="$1" python3 -c '
import json,os,sys
want=os.environ["WANT"]
m=[d for ds in json.load(sys.stdin)["devices"].values() for d in ds if d.get("isAvailable",True) and (d["udid"].lower()==want.lower() or d["name"]==want)]
if len(m)!=1:
    sys.exit("ERROR: simulator %r matches %d available simulators%s" % (want, len(m), (": "+", ".join(d["udid"] for d in m)) if m else ""))
print(m[0]["udid"].upper())
'
}
iphone="$(resolve_sim "$iphone")" || exit 1
ipad="$(resolve_sim "$ipad")" || exit 1
# One foreground lease around the whole run: both simulators exclusively plus the nav-bench slot. ios-gen is NOT held here:
# the nested ios-sim-fixture.sh queues its fixture build (which needs ios-gen) and, with FREDDAI_SIM_FIXTURE_NO_LEASE=1,
# uses the simulator named by FREDDAI_SIM_DEVICE inside this lease instead of leasing one itself.
# FREDDAI_BUILDQ_BIN is overridable only so tests can print the argv.
if [ "${NAVBENCH_LEASED:-}" != 1 ] || [ -z "${FREDDAI_BUILDQ_LEASE:-}" ]; then
  read -r -a bq <<<"${FREDDAI_BUILDQ_BIN:-python3 $repo/scripts/buildq.py}"
  NAVBENCH_LEASED=1 exec "${bq[@]}" lease --resource "sim:$iphone" --resource "sim:$ipad" --resource ios-nav-bench \
    --hold-timeout 5400 --label "ios nav-bench $label" -- bash "$repo/scripts/tests/nav-bench/run.sh" "$label" "$iphone" "$ipad"
fi
bundle=com.freddai.companion
profiles="${NAVBENCH_PROFILES:-fast realistic}"
outroot="${NAVBENCH_OUT:-$repo/docs/verification/nav-cache/$label}"
work="$repo/output/ios-nav-bench"
mkdir -p "$work" "$outroot"
export FREDDAI_REPO_ROOT="$repo"

latency_for() { case "$1" in fast) echo "100-300";; realistic) echo "3500-4900";; *) echo "$1";; esac; }
state_of() { xcrun simctl list devices --json | UDID="$1" python3 -c 'import json,os,sys; print(next(d["state"] for ds in json.load(sys.stdin)["devices"].values() for d in ds if d["udid"]==os.environ["UDID"]))'; }
booted_by_us=""
for u in "$iphone" "$ipad"; do
  if [ "$(state_of "$u")" != Booted ]; then xcrun simctl boot "$u"; booted_by_us="$booted_by_us $u"; fi
  xcrun simctl bootstatus "$u" -b >/dev/null
done

xcodegen generate --spec scripts/tests/nav-bench/project.yml --project-root "$work" --project "$work" >/dev/null
sha="$(git rev-parse --short HEAD)"; dirty="$(git status --short | wc -l | tr -d ' ')"

run_device() { # <kind> <udid> <profile> <app>
  local kind="$1" udid="$2" profile="$3" app="$4"
  local out="$outroot/$kind-$profile"
  rm -rf "$out"; mkdir -p "$out/screenshots"
  local name ios
  name="$(xcrun simctl list devices --json | UDID="$udid" python3 -c 'import json,os,sys; print(next(d["name"] for ds in json.load(sys.stdin)["devices"].values() for d in ds if d["udid"]==os.environ["UDID"]))')"
  ios="$(xcrun simctl list devices --json | UDID="$udid" python3 -c 'import json,os,sys; print(next(k.split(".")[-1] for k,ds in json.load(sys.stdin)["devices"].items() for d in ds if d["udid"]==os.environ["UDID"]))')"
  echo "=== $kind ($name, $ios) profile=$profile latency=$(latency_for "$profile") ==="
  xcrun simctl terminate "$udid" $bundle 2>/dev/null || true
  xcrun simctl uninstall "$udid" $bundle 2>/dev/null || true
  xcrun simctl install "$udid" "$app"
  local appdata; appdata="$(xcrun simctl get_app_container "$udid" $bundle data)"
  xcrun simctl io "$udid" recordVideo --codec h264 --force "$out/recording.mp4" >"$out/record.log" 2>&1 &
  local rec=$!
  sleep 2
  local rc=1 attempt
  for attempt in 1 2; do
    set +e
    TEST_RUNNER_NAVBENCH_DIR="$out" TEST_RUNNER_NAVBENCH_APP_DATA="$appdata" TEST_RUNNER_NAVBENCH_DUMP="${NAVBENCH_DUMP:-}" \
      xcodebuild test -project "$work/NavBench.xcodeproj" -scheme NavBenchUITests \
        -destination "platform=iOS Simulator,id=$udid" CODE_SIGNING_ALLOWED=NO \
        -only-testing:NavBenchUITests >"$out/xcodebuild.log" 2>&1
    rc=$?
    set -e
    # The XCUITest runner sometimes dies before connecting ("crashed with signal kill"); one retry from a cold app.
    if [ $rc -ne 0 ] && [ ! -s "$out/steps.jsonl" ] && [ $attempt = 1 ]; then
      echo "runner failed before any step (exit $rc), retrying once"; xcrun simctl uninstall "$udid" $bundle 2>/dev/null || true; xcrun simctl install "$udid" "$app"; continue
    fi
    break
  done
  sleep 1; kill -INT "$rec" 2>/dev/null || true; wait "$rec" 2>/dev/null || true
python3 "$repo/scripts/register-screen-recording.py" "$out/recording.mp4" || exit 1
  echo "xcodebuild exit $rc (log: $out/xcodebuild.log)"
  mv "$out"/*.png "$out/screenshots/" 2>/dev/null || true
  local data; data="$(xcrun simctl get_app_container "$udid" $bundle data 2>/dev/null || true)"
  if [ -n "$data" ] && [ -f "$data/Library/Caches/commander-diag.log" ]; then cp "$data/Library/Caches/commander-diag.log" "$out/diag.log"
  else echo "WARNING: no commander-diag.log in container '$data'" >&2; : >"$out/diag.log"; fi
  xcrun simctl spawn "$udid" log show --last 30m --style compact --predicate 'subsystem == "com.freddai.companion"' >"$out/oslog.txt" 2>/dev/null || true
  python3 "$repo/scripts/tests/nav-bench/summarize.py" "$out" --device "$name" --ios "$ios" --kind "$kind" --profile "$profile" \
    --latency "$(latency_for "$profile")" --shape "${NAVBENCH_REAL_SHAPE:-0}" --scenario "${NAVBENCH_SCENARIO-thread-sheet-stack}" --sha "$sha" --dirty "$dirty" --label "$label" --xcodebuild-exit "$rc"
}

for profile in $profiles; do
  app="$work/app-$profile.app"
  if [ -z "${NAVBENCH_SKIP_BUILD:-}" ]; then
    echo "=== building fixture app, profile=$profile ==="
    FREDDAI_SIM_FIXTURE_NO_LEASE=1 FREDDAI_SIM_DEVICE="$iphone" VITE_COMPANION_FIXTURE_REAL_SHAPE="${NAVBENCH_REAL_SHAPE:-}" VITE_COMPANION_FIXTURE_LATENCY="$(latency_for "$profile")" VITE_COMPANION_FIXTURE_SCENARIO="${NAVBENCH_SCENARIO-thread-sheet-stack}" \
      bash scripts/ios-sim-fixture.sh >"$work/build-$profile.log" 2>&1 || { echo "fixture build failed, see $work/build-$profile.log" >&2; tail -30 "$work/build-$profile.log" >&2; exit 1; }
    # Copy the queue's immutable stored build (the shared gen/ dir may already hold another thread's build).
    built="$(sed -n 's/^FIXTURE_APP=//p' "$work/build-$profile.log" | tail -1)"
    [ -d "$built" ] || { echo "no FIXTURE_APP in $work/build-$profile.log" >&2; exit 1; }
    rm -rf "$app"; cp -R "$built" "$app"
  fi
  [ -d "$app" ] || { echo "missing $app" >&2; exit 1; }
  [ -n "${NAVBENCH_ONLY_DEVICE:-}" ] && [ "$NAVBENCH_ONLY_DEVICE" != iphone ] || run_device iphone "$iphone" "$profile" "$app"
  [ -n "${NAVBENCH_ONLY_DEVICE:-}" ] && [ "$NAVBENCH_ONLY_DEVICE" != ipad ] || run_device ipad "$ipad" "$profile" "$app"
done

if [ -n "${NAVBENCH_SHUTDOWN:-}" ]; then for u in $booted_by_us; do xcrun simctl shutdown "$u"; done; fi
xcrun simctl list devices booted
echo "results: $outroot"
