#!/usr/bin/env bash
# Offline end-to-end replay benchmark of the voice-call pipeline: gen fixtures -> Rust replay -> TS controller replay.
# Never plays audio: `say` only writes files. Never writes to the real app data dir.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
W="${REPLAY_WORKDIR:-/tmp/freddai-voice-replay}"
FIX="$W/fixtures"; ROOT="${REPLAY_ROOT:-$W/root}"
APP="$HOME/Library/Application Support/com.freddai.desktop"
START=$(date +%s)

# Shadow model root: copies settings, symlinks the (read-only used) models, so the real app dir is never written.
if [ -z "${REPLAY_ROOT:-}" ]; then
  mkdir -p "$ROOT/voice"
  cp "$APP/voice/settings.json" "$ROOT/voice/settings.json"
  ln -sfn "$APP/voice/models" "$ROOT/voice/models"
fi

echo "== 1/3 fixtures"; python3 -I "$HERE/gen.py" "$FIX"
echo "== 2/3 rust replay (release)"
cd "$REPO"
rm -f "$W/replay.json"  # a stale result from an earlier run must never pass for this one
set +e
REPLAY_MANIFEST="$FIX/manifest.json" REPLAY_OUT="$W/replay.json" REPLAY_ROOT="$ROOT" REPLAY_SILENCE_MS="${REPLAY_SILENCE_MS:-700}" \
  python3 "$REPO/scripts/buildq.py" lease --resource cargo-release --label "voice-replay cargo test --release" -- \
  bash -c 'cargo test --release -p freddai-native --lib voice::replay -- --ignored --nocapture 2>&1' | grep -E "^\[buildq\]|^replay:|^===|^ +[0-9]+ ms|^median|test result|error(\[|:)"
cargo_rc="${PIPESTATUS[0]}"
set -e
case "$cargo_rc" in
  0) ;;
  124|125) echo "ERROR: the cargo-release lease timed out (exit $cargo_rc); the rust replay did not run to completion." >&2; exit "$cargo_rc";;
  *) echo "ERROR: the rust replay (lease + cargo test --release) failed with exit $cargo_rc." >&2; exit "$cargo_rc";;
esac
test -s "$W/replay.json" || { echo "rust replay produced no output"; exit 1; }
echo "== 3/3 controller replay (vitest)"
cd "$REPO/packages/app"
VOICE_REPLAY_JSON="$W/replay.json" VOICE_REPLAY_MANIFEST="$FIX/manifest.json" VOICE_REPLAY_REPORT_DIR="$W" \
  npx vitest run src/desktop/voiceCall.replay 2>&1 | tail -8
echo; cat "$W/report.txt"
echo; echo "total: $(( $(date +%s) - START )) s   (report: $W/report.json)"
