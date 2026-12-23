#!/usr/bin/env bash
# usage: sweep.sh <silence_ms> <target_ms>...   -> /tmp/call-latency-bench/endpoint/s<S>_t<T>/report.json
# Rust replay runs once per silence value (via buildq lease), the controller replay once per target.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; REPO="$(cd "$HERE/../.." && pwd)"
E=/tmp/call-latency-bench/endpoint; FIX=$E/fixtures; ROOT=$E/root
S="$1"; shift
APP="$HOME/Library/Application Support/com.freddai.desktop"
[ -f "$FIX/manifest.json" ] || python3 -I "$HERE/gen_extra.py" "$FIX"
mkdir -p "$ROOT/voice"; cp "$APP/voice/settings.json" "$ROOT/voice/settings.json"; ln -sfn "$APP/voice/models" "$ROOT/voice/models"
R=$E/rust_s$S; mkdir -p "$R"; rm -f "$R/replay.json"
cd "$REPO"
REPLAY_MANIFEST="$FIX/manifest.json" REPLAY_OUT="$R/replay.json" REPLAY_ROOT="$ROOT" REPLAY_SILENCE_MS="$S" \
  python3 scripts/buildq.py lease --resource cargo-release --label "call-latency-bench rust replay s$S" -- \
  bash -c 'cargo test --release -p freddai-native --lib voice::replay -- --ignored --nocapture 2>&1' | grep -E "^\[buildq\]|error(\[|:)|test result" || true
test -s "$R/replay.json" || { echo "ERROR: rust replay produced no output for silence $S"; exit 1; }
cd "$REPO/packages/app"
for T in "$@"; do
  D=$E/s${S}_t$T; mkdir -p "$D"; rm -f "$D/report.json"
  BENCH_SEND_AFTER_COMPLETE_MS=$T VOICE_REPLAY_JSON="$R/replay.json" VOICE_REPLAY_MANIFEST="$FIX/manifest.json" VOICE_REPLAY_REPORT_DIR="$D" \
    npx vitest run --config "$HERE/vitest.config.ts" --root "$REPO/packages/app" 2>&1 | grep -E "Tests |FAIL|Error" || true
  test -s "$D/report.json" || echo "ERROR: no report for s$S t$T"
done
