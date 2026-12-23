#!/bin/bash
# Compiles and runs the pure CallEndpointer + BargeInDetector tests on macOS (no Xcode project needed).
set -euo pipefail
cd "$(dirname "$0")/../../.."
out="$(mktemp -d)/call-endpointer-test"
swiftc -O apps/native/src-tauri/plugins/native-shell/ios/Sources/CallInputGate.swift scripts/tests/ios-call-endpointer/InputGateTests.swift apps/native/src-tauri/plugins/native-shell/ios/Sources/CallEndpointer.swift apps/native/src-tauri/plugins/native-shell/ios/Sources/BargeInDetector.swift apps/native/src-tauri/plugins/native-shell/ios/Sources/ChimeSynth.swift scripts/tests/ios-call-endpointer/BargeInTests.swift apps/native/src-tauri/plugins/native-shell/ios/Sources/CallBackgroundPolicy.swift scripts/tests/ios-call-endpointer/KeepAliveTests.swift scripts/tests/ios-call-endpointer/ChimeTests.swift apps/native/src-tauri/plugins/native-shell/ios/Sources/CallStandby.swift scripts/tests/ios-call-endpointer/StandbyTests.swift scripts/tests/ios-call-endpointer/main.swift -o "$out"
"$out"
