#!/bin/bash
# Generate synthetic test clips + ground truth into /tmp/standby-replay (synthetic audio only).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${STANDBY_REPLAY_DIR:-/tmp/standby-replay}"
mkdir -p "$OUT/bin"
swiftc -O "$HERE/build-clips.swift" -o "$OUT/bin/build-clips"
"$OUT/bin/build-clips" "$HERE/manifest.json" "$OUT"
