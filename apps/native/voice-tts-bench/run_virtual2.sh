#!/bin/bash
# Round 2: fix for chunk-0 underruns seen in round 1 (small first interval + tail hold-back). Virtual playback.
O=/Users/denisduvauchelle/Documents/voice-library/bench/smooth
P="/Users/denisduvauchelle/Library/Application Support/com.freddai.desktop/voice/tts/venv/bin/python"
cd "$(dirname "$0")"
PAUSES=--helper-arg=--pauses=clause=75,sentence=300,paragraph=500,item=450
run() { name=$1; pol=$2; shift 2; uptime > $O/load_$name.txt; "$P" replay.py --server proto_server.py --helper-arg=--virtual --policy $pol --mode stream --runs 3 --out $O/$name.json --tag $name "$@" > $O/$name.log 2>&1; }
run v_rec_i1 rec --helper-arg=--interval0=1.0 --helper-arg=--interval-rest=1.0 --helper-arg=--trim --helper-arg=--hold-ms=300 $PAUSES --helper-arg=--fade-ms=8 --helper-arg=--gate
run v_rec_i05h150 rec --helper-arg=--interval0=0.5 --helper-arg=--interval-rest=1.0 --helper-arg=--trim --helper-arg=--hold-ms=150 $PAUSES --helper-arg=--fade-ms=8 --helper-arg=--gate
