#!/usr/bin/env bash
# Mic-leak test for the "still working" cues. Silent: `say -o` only, nothing is played. Own workdir, never touches /tmp/freddai-voice-replay.
# 1 synth fixtures  2 Silero stand-in (onnxruntime)  3 real Segmenter + Silero gate via the voice-replay harness (cargo through buildq)
# 4 TS controller replay (vitest)  5 analyse -> $W/leak_report.{txt,json}
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
export PYTHONDONTWRITEBYTECODE=1
W="${REPLAY_WORKDIR:-/tmp/call-latency-bench/cues/replay}"
FIX="$W/fixtures"; ROOT="${REPLAY_ROOT:-$W/root}"
APP="$HOME/Library/Application Support/com.freddai.desktop"
TTSPY="$APP/voice/tts/venv/bin/python"       # has numpy + scipy
ORTPY="${ORT_PYTHON:-/opt/homebrew/bin/python3.14}"  # has numpy + onnxruntime
mkdir -p "$W"
if [ -z "${REPLAY_ROOT:-}" ]; then
  mkdir -p "$ROOT/voice"; cp "$APP/voice/settings.json" "$ROOT/voice/settings.json"; ln -sfn "$APP/voice/models" "$ROOT/voice/models"
fi
echo "== 1/5 fixtures";  "$TTSPY" "$HERE/leak_fixtures.py" "$FIX"
echo "== 2/5 silero stand-in"; "$ORTPY" -I "$HERE/silero_standin.py" "$FIX" "$W/silero.json"
echo "== 3/5 rust replay (release, real Segmenter)"
cd "$REPO"; rm -f "$W/replay.json"
set +e
REPLAY_MANIFEST="$FIX/manifest.json" REPLAY_OUT="$W/replay.json" REPLAY_ROOT="$ROOT" REPLAY_SILENCE_MS="${REPLAY_SILENCE_MS:-700}" \
  python3 "$REPO/scripts/buildq.py" lease --resource cargo-release --label "cue-leak cargo test --release" -- \
  bash -c 'cargo test --release -p freddai-native --lib voice::replay -- --ignored --nocapture 2>&1' | tee "$W/rust.log" | grep -E "^\[buildq\]|^replay:|test result|error(\[|:)"
rc="${PIPESTATUS[0]}"; set -e
[ "$rc" = 0 ] || { echo "ERROR: rust replay failed (exit $rc), see $W/rust.log" >&2; exit "$rc"; }
test -s "$W/replay.json" || { echo "rust replay produced no output" >&2; exit 1; }
echo "== 4/5 controller replay (vitest)"
( cd "$REPO/packages/app"; VOICE_REPLAY_JSON="$W/replay.json" VOICE_REPLAY_MANIFEST="$FIX/manifest.json" VOICE_REPLAY_REPORT_DIR="$W" \
  npx vitest run src/desktop/voiceCall.replay 2>&1 | tail -8 ) || echo "WARN: vitest step failed (non-fatal for the leak table)"
echo "== 5/5 analyse"; python3 -I "$HERE/leak_report.py" "$W"
