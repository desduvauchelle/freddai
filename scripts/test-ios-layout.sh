#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
repo="$PWD"
# One foreground lease around the whole run: an exclusive iPad simulator (or FREDDAI_SIM_DEVICE) plus the layout-test slot.
# The nested ios-sim-fixture.sh reuses this lease. FREDDAI_BUILDQ_BIN is overridable only so tests can print the argv.
if [ "${FREDDAI_LAYOUT_LEASED:-}" != 1 ] || [ -z "${FREDDAI_BUILDQ_LEASE:-}" ]; then
  read -r -a bq <<<"${FREDDAI_BUILDQ_BIN:-python3 $repo/scripts/buildq.py}"
  sim_args=(--sim-family ipad)
  if [ -n "${FREDDAI_SIM_DEVICE:-}" ]; then sim_args=(--sim "$FREDDAI_SIM_DEVICE"); fi
  FREDDAI_LAYOUT_LEASED=1 exec "${bq[@]}" lease --reuse-env "${sim_args[@]}" --resource ios-layout-tests --hold-timeout 3600 \
    --label "ios layout tests ${1:-}" -- bash "$repo/scripts/test-ios-layout.sh" "$@"
fi
export FREDDAI_REPO_ROOT="$PWD"
device="${FREDDAI_SIM_DEVICE:-}"
if [ -z "$device" ]; then
  device="$(xcrun simctl list devices available --json | python3 -c 'import json,sys; print(next(d["udid"] for ds in json.load(sys.stdin)["devices"].values() for d in ds if d["name"].startswith("iPad")))')"
fi
scheme=CompanionLayoutTests
if [ "${1:-}" = --ui ]; then
  scheme=CompanionLayoutUITests
  [ -n "${FREDDAI_SKIP_FIXTURE_BUILD:-}" ] || FREDDAI_SIM_DEVICE="$device" bash scripts/ios-sim-fixture.sh
fi
mkdir -p output/ios-layout-tests
xcodegen generate --spec scripts/tests/ios-layout/project.yml --project-root output/ios-layout-tests --project output/ios-layout-tests
xcodebuild test -project output/ios-layout-tests/CompanionLayoutTests.xcodeproj \
  -scheme "$scheme" -destination "platform=iOS Simulator,id=$device" \
  -derivedDataPath output/ios-layout-tests/DerivedData CODE_SIGNING_ALLOWED=NO ${XCODEBUILD_EXTRA:-}
