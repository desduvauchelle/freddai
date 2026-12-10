#!/bin/bash
# Experiment F: contention (2 background generation-loop processes) with vs without the behind-schedule gate; virtual playback; interleaved.
O=/Users/denisduvauchelle/Documents/voice-library/bench/smooth
P="/Users/denisduvauchelle/Library/Application Support/com.freddai.desktop/voice/tts/venv/bin/python"
cd "$(dirname "$0")"
BASE="--helper-arg=--virtual --helper-arg=--interval0=0.5 --helper-arg=--interval-rest=1.0 --helper-arg=--trim --helper-arg=--hold-ms=150 --helper-arg=--pauses=clause=75,sentence=300,paragraph=500,item=450 --helper-arg=--fade-ms=8"
for k in 1 2 3; do
  for g in nogate gate; do
    G=""; [ $g = gate ] && G="--helper-arg=--gate"
    uptime > $O/load_f_${g}_$k.txt
    "$P" replay.py --server proto_server.py $BASE $G --policy rec --replies LONG,LIST --mode stream --runs 1 --bg 2 --out $O/f_${g}_$k.json --tag f${g}$k > $O/f_${g}_$k.log 2>&1
  done
done
