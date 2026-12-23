#!/bin/bash
# End-to-end: build clips, compile replay harness (+ real CallStandby.swift if present), replay on-device, print summary.
# usage: run.sh [--synthetic] [--filter substr] [--jobs N] [--speed X] [--report-only]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
OUT="${STANDBY_REPLAY_DIR:-/tmp/standby-replay}"
STANDBY="$REPO/apps/native/src-tauri/plugins/native-shell/ios/Sources/CallStandby.swift"
mkdir -p "$OUT/bin"
[[ -f "$OUT/truth.json" ]] || "$HERE/make-clips.sh"
ADAPTER="$HERE/standby_adapter_stub.swift"; EXTRA=()
if [[ -f "$STANDBY" && -f "$HERE/standby_adapter.swift" ]]; then ADAPTER="$HERE/standby_adapter.swift"; EXTRA=("$STANDBY"); echo "[run] compiling real CallStandby.swift into the harness"; else echo "[run] CallStandby.swift/adapter not available: own matcher only"; fi
# Info.plist embedded so the CLI carries NSSpeechRecognitionUsageDescription
mkdir -p "$OUT/build" && cp "$HERE/replay.swift" "$OUT/build/main.swift"  # multi-file builds need the entry file named main.swift
swiftc -O "$OUT/build/main.swift" "$ADAPTER" ${EXTRA[@]+"${EXTRA[@]}"} -o "$OUT/bin/replay" \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$HERE/Info.plist"
if [[ " $* " == *" --synthetic "* ]]; then
  # recognizer-free: modelled timelines through the adapter, no speech authorization needed
  "$OUT/bin/replay" --clips "$OUT/clips" --truth "$OUT/truth.json" --out "$OUT" "$@" 2>&1 | tee "$OUT/run-synthetic.log"
  exit 0
fi
# TCC attributes speech access to the *responsible process*; a bare CLI launched from a terminal/agent aborts with
# "no NSSpeechRecognitionUsageDescription". So run the binary as its own .app via LaunchServices (open -W).
APP="$OUT/StandbyReplay.app"
rm -rf "$APP"; mkdir -p "$APP/Contents/MacOS"
cp "$OUT/bin/replay" "$APP/Contents/MacOS/replay"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.freddai.standby-replay</string>
<key>CFBundleName</key><string>StandbyReplay</string>
<key>CFBundleExecutable</key><string>replay</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
<key>NSSpeechRecognitionUsageDescription</key><string>Replays synthetic test audio through on-device speech recognition.</string>
</dict></plist>
PLIST
codesign --force --sign - "$APP" >/dev/null
: > "$OUT/run.log"
open -W -n --stdout "$OUT/run.log" --stderr "$OUT/run.log" "$APP" --args --clips "$OUT/clips" --truth "$OUT/truth.json" --out "$OUT" "$@" &
OPEN_PID=$!
tail -f "$OUT/run.log" --pid=$OPEN_PID 2>/dev/null || { tail -n +1 -f "$OUT/run.log" & TAILP=$!; wait $OPEN_PID; kill $TAILP 2>/dev/null || true; }
wait $OPEN_PID || true
