#!/bin/bash
# usage: loadrun.sh LABEL NBUSY [REPLIES=LONG] [RUNS=3]   env: TTS_QOS, TTS_CMD_PREFIX pass through to the helper
# starts NBUSY busy-loop processes, runs replay.py (policy rec), kills ONLY those PIDs.
L=$1; N=$2; R=${3:-LONG}; RUNS=${4:-3}
D=/Users/denisduvauchelle/Documents/voice-library/bench/smooth/load; mkdir -p $D
HERE="$(cd "$(dirname "$0")" && pwd)"
PY="$HOME/Library/Application Support/com.freddai.desktop/voice/tts/venv/bin/python"
PIDS=()
for i in $(seq 1 $N); do yes >/dev/null & PIDS+=($!); done
trap 'kill "${PIDS[@]}" 2>/dev/null' EXIT
for i in $(seq 1 ${GPU_HOGS:-0}); do "$PY" "$HERE/gpuhog.py" >/dev/null 2>&1 & PIDS+=($!); done
sleep 4
echo "label=$L busy=$N qos=${TTS_QOS:-} gpu_hogs=${GPU_HOGS:-0} prefix=${TTS_CMD_PREFIX:-} $(uptime)"
"$PY" "$HERE/replay.py" --policy rec --replies $R --runs $RUNS --tee-dir /tmp/tts-load-tee --out $D/$L.json 2>&1
echo "after: $(uptime)"
