#!/bin/bash
# Compiles and runs the pure CallEndpointer test on macOS (no Xcode project needed).
set -euo pipefail
cd "$(dirname "$0")/../../.."
out="$(mktemp -d)/call-endpointer-test"
swiftc -O apps/native/src-tauri/plugins/native-shell/ios/Sources/CallEndpointer.swift scripts/tests/ios-call-endpointer/main.swift -o "$out"
"$out"
