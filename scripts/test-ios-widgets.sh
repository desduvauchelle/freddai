#!/bin/bash
# Home Screen widget tour against the ALREADY INSTALLED Freddai companion app on a simulator.
# Does not build or install the app. Usage:
#   FREDDAI_SIM_DEVICE=<udid> bash scripts/test-ios-widgets.sh [test-filter]
# e.g. test-filter "test05_deepLinkWarm" (a test method name) (default: whole tour, in name order).
# Screenshots land in output/widgets-verify/shots/, notes in notes.txt there.
set -euo pipefail
cd "$(dirname "$0")/.."
repo="$PWD"
[ -n "${FREDDAI_SIM_DEVICE:-}" ] || { echo "FREDDAI_SIM_DEVICE (simulator UDID) is required" >&2; exit 2; }
# One foreground lease around the whole run: the named simulator exclusively plus the widget-test slot.
# FREDDAI_BUILDQ_BIN is overridable only so tests can print the argv.
if [ "${FREDDAI_WIDGETS_LEASED:-}" != 1 ] || [ -z "${FREDDAI_BUILDQ_LEASE:-}" ]; then
  read -r -a bq <<<"${FREDDAI_BUILDQ_BIN:-python3 $repo/scripts/buildq.py}"
  FREDDAI_WIDGETS_LEASED=1 exec "${bq[@]}" lease --reuse-env --sim "$FREDDAI_SIM_DEVICE" --resource ios-widget-tests --hold-timeout 3600 \
    --label "ios widget tests ${1:-}" -- bash "$repo/scripts/test-ios-widgets.sh" "$@"
fi
export FREDDAI_REPO_ROOT="$PWD"
device="$FREDDAI_SIM_DEVICE"
group="$(xcrun simctl get_app_container "$device" com.freddai.companion groups | cut -f2)"
json="$group/widget-boards.json"
[ -f "$json" ] || { echo "no $json: open the companion app on this simulator first" >&2; exit 2; }
shots="$PWD/output/widgets-verify/shots"
mkdir -p "$shots" output/ios-widget-tests
export TEST_RUNNER_FREDDAI_WIDGET_JSON="$json"
export TEST_RUNNER_FREDDAI_SHOTS_DIR="$shots"
only=()
[ -z "${1:-}" ] || only=(-only-testing:"WidgetTourUITests/WidgetTourUITests/${1#WidgetTourUITests/}")
xcodegen generate --spec scripts/tests/ios-widgets/project.yml --project-root output/ios-widget-tests --project output/ios-widget-tests
xcodebuild test -project output/ios-widget-tests/WidgetTourTests.xcodeproj \
  -scheme WidgetTourUITests -destination "platform=iOS Simulator,id=$device" \
  -derivedDataPath output/ios-widget-tests/DerivedData CODE_SIGNING_ALLOWED=NO ${only[@]+"${only[@]}"} ${XCODEBUILD_EXTRA:-}
echo "json syncedAt now: $(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["syncedAt"])' "$json") (epoch ms; wall clock $(date +%s)000)"
