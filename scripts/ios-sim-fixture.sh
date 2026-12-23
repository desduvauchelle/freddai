#!/bin/bash
# Builds the iOS simulator app with the offline fixture client (VITE_COMPANION_FIXTURE=1), installs it
# on a queue-managed simulator and launches it. Never pairs, never touches accounts. Not used by ios:install.
#  - The build goes through the build queue (kind ios-sim-build): identical requests share one build.
#  - The simulator comes from the queue's pool: inside an existing lease (FREDDAI_BUILDQ_LEASE + FREDDAI_BUILDQ_SIM,
#    e.g. from test-ios-layout.sh) it is used as is; standalone, one is leased for FREDDAI_SIM_HOLD_SECS (default 1200)
#    and stays reserved for you after the script ends (release/renew commands are printed).
#  - FREDDAI_SIM_DEVICE=<udid|name> asks for a specific simulator.
set -euo pipefail
cd "$(dirname "$0")/.."
repo="$PWD"
# Overridable only so tests can print the argv instead of queueing anything.
read -r -a bq <<<"${FREDDAI_BUILDQ_BIN:-python3 $repo/scripts/buildq.py}"
export VITE_COMPANION_FIXTURE=1
export VITE_COMPANION_FIXTURE_MANY="${VITE_COMPANION_FIXTURE_MANY:-}"
# Relay-like latency for every fake Mac call, e.g. 300-1500 (ms). Empty = instant.
export VITE_COMPANION_FIXTURE_LATENCY="${VITE_COMPANION_FIXTURE_LATENCY:-}"
# Replies never complete in the fixture, so a sent follow-up stays in the queued-message strip (layout tests).
export VITE_COMPANION_FIXTURE_STALL="${VITE_COMPANION_FIXTURE_STALL:-1}"
# A heavy real account's data shape (36 projects, 1,567 threads, 58 Master Chief to-dos), placeholder text only.
export VITE_COMPANION_FIXTURE_REAL_SHAPE="${VITE_COMPANION_FIXTURE_REAL_SHAPE:-}"
# Fixture-only automation, e.g. nested-sheets (opens a thread, then Settings, then Add project over it, then closes them).
# Long model labels (layout checks): "Claude Opus 5.5 (extended thinking)" etc.
# A fake reply that stays "Thinking…" for this many ms, then streams text forever ("Responding…"); layout checks only.
export VITE_COMPANION_FIXTURE_RESPOND_AFTER_MS="${VITE_COMPANION_FIXTURE_RESPOND_AFTER_MS:-}"
# Every call-turn submission is rejected with a non-retryable error (failed-send chime test).
export VITE_COMPANION_FIXTURE_FAIL_SEND="${VITE_COMPANION_FIXTURE_FAIL_SEND:-}"
# Keeps the call's reply voice on (fixture IO records, plays nothing); needed for the sent chime, which is skipped as "muted" otherwise.
export VITE_COMPANION_FIXTURE_SPEAK="${VITE_COMPANION_FIXTURE_SPEAK:-}"
export VITE_COMPANION_FIXTURE_LONG_MODEL="${VITE_COMPANION_FIXTURE_LONG_MODEL:-}"
export VITE_COMPANION_FIXTURE_SCENARIO="${VITE_COMPANION_FIXTURE_SCENARIO:-}"
# Offline states: OFFLINE=1 makes every snapshot call reject like an unreachable Mac; OFFLINE_AFTER=<n> lets the first n snapshot calls succeed, then rejects (cached content + connection down, a never-loaded thread).
export VITE_COMPANION_FIXTURE_OFFLINE="${VITE_COMPANION_FIXTURE_OFFLINE:-}"
export VITE_COMPANION_FIXTURE_OFFLINE_AFTER="${VITE_COMPANION_FIXTURE_OFFLINE_AFTER:-}"
# Dictation (composer mic) E2E: TRANSCRIBE_MS=<ms> delays the fake transcription before it resolves (e.g. 3000, to screenshot the in-between state);
# TRANSCRIBE_FAIL=1 rejects it with a clear error ("Dictation failed: ..."); TRANSCRIBE_EMPTY=1 resolves with empty text ("Didn't catch anything").
export VITE_COMPANION_FIXTURE_TRANSCRIBE_MS="${VITE_COMPANION_FIXTURE_TRANSCRIBE_MS:-}"
export VITE_COMPANION_FIXTURE_TRANSCRIBE_FAIL="${VITE_COMPANION_FIXTURE_TRANSCRIBE_FAIL:-}"
export VITE_COMPANION_FIXTURE_TRANSCRIBE_EMPTY="${VITE_COMPANION_FIXTURE_TRANSCRIBE_EMPTY:-}"

app="apps/native/src-tauri/gen/apple/build/arm64-sim/Freddai.app"

# ----------------------------------------------------------------------------- mode: --buildq-build
if [ "${1:-}" = "--buildq-build" ]; then
  : "${FREDDAI_BUILDQ_RUNNER:?--buildq-build must run inside the build queue}"
  echo "::buildq phase sim-build"
  rm -rf "$app"  # never serve a stale app if this build fails
  pnpm --filter @freddai/native tauri ios build --debug --ci --target aarch64-sim
  [ -d "$app" ] || { echo "Simulator Freddai.app not found" >&2; exit 1; }
  exe="$app/$(plutil -extract CFBundleExecutable raw "$app/Info.plist")"
  archs="$(lipo -archs "$exe")" || { echo "ERROR: lipo -archs failed for $exe" >&2; exit 1; }
  case " $archs " in *" arm64 "*) ;; *) echo "ERROR: simulator executable archs '$archs' do not include arm64" >&2; exit 1;; esac
  platform="$(vtool -show-build "$exe" | awk '/platform /{print $2; exit}')"
  [ "$platform" = IOSSIMULATOR ] || { echo "ERROR: executable platform is '$platform', expected IOSSIMULATOR" >&2; exit 1; }
  echo "::buildq note platform=$platform archs=$archs scenario=${VITE_COMPANION_FIXTURE_SCENARIO:-none}"
  echo "::buildq store $app Freddai.app"
  exit 0
fi

# ----------------------------------------------------------------------------- build through the queue
# One key per fixture variable (empty ones included), so different fixture flavours never share a build.
keys=()
while IFS= read -r name; do keys+=(--key "$name=${!name}"); done < <(env | sed -n 's/^\(VITE_COMPANION_FIXTURE[A-Za-z0-9_]*\)=.*/\1/p' | sort)
json="$(mktemp -t freddai-sim-build).json"
rc=0
# Bound rebuildable output, then refuse early instead of filling the disk mid-build (docs/disk-guard.md).
python3 -I "$repo/scripts/disk-guard.py" cargo >/dev/null || echo "WARNING: disk-guard cargo cleanup failed" >&2
python3 -I "$repo/scripts/disk-guard.py" require --gb 12 || exit $?
"${bq[@]}" submit --kind ios-sim-build --label "ios sim fixture" \
  --key profile=debug --key target=aarch64-sim "${keys[@]}" \
  --resource ios-gen \
  --input crates --input apps/native --input packages --input vendor \
  --input Cargo.toml --input Cargo.lock --input package.json --input pnpm-lock.yaml --input pnpm-workspace.yaml --input tsconfig.base.json \
  --input scripts/ios-sim-fixture.sh --input scripts/sync-ios-icons.py \
  --input ':(exclude)apps/native/src-tauri/plugins/native-shell/android' \
  --input ':(exclude)apps/native/src-tauri/tauri.android.conf.json' \
  --input ':(exclude)apps/native/vite.android.config.ts' \
  --input ':(exclude)apps/native/show-and-tell' \
  --reuse-max-age 43200 \
  --json-result "$json" -- bash "$repo/scripts/ios-sim-fixture.sh" --buildq-build || rc=$?
if [ "$rc" != 0 ]; then echo "ios-sim-fixture: the simulator build failed through the queue (exit $rc)." >&2; exit "$rc"; fi
stored="$(python3 -I - "$json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))['resolution']
a = [x for x in r.get('artifacts', []) if x['path'].rstrip('/').endswith('/Freddai.app')]
if not a:
    sys.exit('ERROR: the build result has no stored Freddai.app artifact: ' + json.dumps(r.get('artifacts')))
print(a[-1]['path'])
PY
)"

# Parseable by callers that need the immutable built app (e.g. scripts/tests/nav-bench/run.sh).
echo "FIXTURE_APP=$stored"

# ----------------------------------------------------------------------------- simulator from the queue's pool
lease_id=""; lease_expires=""; own_lease=0
upper() { printf '%s' "$1" | tr '[:lower:]' '[:upper:]'; }
# True only if the enclosing live lease really holds this simulator (a stale env var must not let us use someone else's sim).
lease_holds_sim() { [ -n "${FREDDAI_BUILDQ_LEASE:-}" ] && [ -n "$1" ] && "${bq[@]}" lease-holds "$FREDDAI_BUILDQ_LEASE" "sim:$(upper "$1")" >/dev/null 2>&1; }
if lease_holds_sim "${FREDDAI_BUILDQ_SIM:-}"; then
  sim="$FREDDAI_BUILDQ_SIM"; lease_id="$FREDDAI_BUILDQ_LEASE"
  echo "Using simulator $sim from the enclosing lease $lease_id."
elif [ "${FREDDAI_SIM_FIXTURE_NO_LEASE:-}" = 1 ] && lease_holds_sim "${FREDDAI_SIM_DEVICE:-}"; then
  sim="$FREDDAI_SIM_DEVICE"; lease_id="$FREDDAI_BUILDQ_LEASE"
  echo "Using simulator $sim named by the caller; the enclosing lease $lease_id holds it."
else
  lease_args=(--sim-family iphone)
  if [ -n "${FREDDAI_SIM_DEVICE:-}" ]; then lease_args=(--sim "$FREDDAI_SIM_DEVICE"); fi
  # Heartbeats ("waiting for a simulator...") must stay visible while we wait, so tee instead of capturing.
  lease_log="$(mktemp -t freddai-sim-lease)"
  set +e
  "${bq[@]}" lease "${lease_args[@]}" --label "ios sim fixture" --detach --hold-timeout "${FREDDAI_SIM_HOLD_SECS:-1200}" 2>&1 | tee "$lease_log"
  lease_rc="${PIPESTATUS[0]}"
  set -e
  [ "$lease_rc" = 0 ] || { echo "ERROR: could not lease a simulator (buildq lease exit $lease_rc)." >&2; exit "$lease_rc"; }
  lease_id="$(sed -n 's/^lease: //p' "$lease_log" | head -1)"
  sim="$(sed -n 's/^sim: //p' "$lease_log" | head -1)"
  lease_expires="$(sed -n 's/^expires: //p' "$lease_log" | head -1)"
  own_lease=1
  [ -n "$lease_id" ] && [ -n "$sim" ] || { echo "ERROR: could not parse the simulator lease from: $(cat "$lease_log")" >&2; exit 1; }
  # A lease this script took must not stay reserved if the install fails.
  trap '[ "$own_lease" = 1 ] && "${bq[@]}" release "$lease_id" >/dev/null 2>&1 || true' ERR
fi

xcrun simctl install "$sim" "$stored"
xcrun simctl launch "$sim" com.freddai.companion
if [ "$own_lease" = 1 ]; then
  trap - ERR
  echo
  echo "Simulator $sim is reserved for this thread until $lease_expires (lease $lease_id)."
  echo "Release when done: python3 scripts/buildq.py release $lease_id"
  echo "Need longer:       python3 scripts/buildq.py renew --hold-timeout 1200 $lease_id"
fi
