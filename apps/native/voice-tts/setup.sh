#!/bin/bash
# Creates Freddai's own TTS venv at <tts_dir>/venv and makes sure the model is in the HF cache.
# Usage: setup.sh <tts_dir>      Idempotent. Fails loudly (stderr + non-zero exit).
set -euo pipefail

MODEL="mlx-community/Qwen3-TTS-12Hz-0.6B-Base-8bit"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REQ="$HERE/requirements.txt"

fail() { echo "error: $*" >&2; exit 1; }
trap 'rc=$?; [ $rc -ne 0 ] && echo "error: setup failed (exit $rc) at line $LINENO" >&2' EXIT

[ $# -eq 1 ] && [ -n "$1" ] || fail "usage: setup.sh <tts_dir>"
[ -f "$REQ" ] || fail "missing $REQ"
TTS_DIR="$1"
VENV="$TTS_DIR/venv"
MARK="$VENV/.freddai-setup-ok"
[ "$(uname -s)" = "Darwin" ] && [ "$(uname -m)" = "arm64" ] || fail "Apple Silicon macOS is required"

HASH="$( { shasum -a 256 "$REQ"; echo "$MODEL"; } | shasum -a 256 | cut -d' ' -f1)"

mkdir -p "$TTS_DIR"

py_ok() { "$1" -c 'import sys; sys.exit(0 if (3,10) <= sys.version_info[:2] < (3,14) else 1)' >/dev/null 2>&1; }

if [ -x "$VENV/bin/python" ] && [ -f "$MARK" ] && [ "$(cat "$MARK")" = "$HASH" ]; then
  echo "step: environment already set up"
else
  rm -f "$MARK"
  if command -v uv >/dev/null 2>&1; then
    echo "step: creating venv with uv (python 3.12)"
    uv venv --python 3.12 --allow-existing "$VENV" >&2 || fail "uv could not create a python 3.12 venv"
    echo "step: installing pinned packages"
    uv pip install --python "$VENV/bin/python" -r "$REQ" >&2 || fail "package install failed"
  else
    PY=""
    for c in python3.12 python3.13 python3.11 python3.10 python3; do
      p="$(command -v "$c" 2>/dev/null || true)"
      if [ -n "$p" ] && py_ok "$p"; then PY="$p"; break; fi
    done
    [ -n "$PY" ] || fail "no python3 between 3.10 and 3.13 found (install python 3.12 or uv)"
    echo "step: creating venv with $PY"
    "$PY" -m venv "$VENV" >&2 || fail "python venv creation failed"
    echo "step: installing pinned packages"
    "$VENV/bin/python" -m pip install --quiet -r "$REQ" >&2 || fail "package install failed"
  fi
  echo "step: verifying imports"
  "$VENV/bin/python" -c 'import mlx.core, mlx_audio, sounddevice, numpy' >&2 || fail "installed packages do not import"
fi

echo "step: checking model cache"
CACHED="$(HF_HUB_OFFLINE=1 "$VENV/bin/python" -c '
import sys
from huggingface_hub import snapshot_download
try:
    snapshot_download(sys.argv[1]); print("yes")
except Exception:
    print("no")
' "$MODEL" 2>/dev/null || echo no)"
if [ "$CACHED" = "yes" ]; then
  echo "step: model already cached"
else
  echo "step: downloading model $MODEL (network)"
  env -u HF_HUB_OFFLINE -u TRANSFORMERS_OFFLINE "$VENV/bin/python" -c '
import sys
from huggingface_hub import snapshot_download
snapshot_download(sys.argv[1])
' "$MODEL" >&2 || fail "model download failed"
fi

printf '%s' "$HASH" > "$MARK"
echo "ok"
