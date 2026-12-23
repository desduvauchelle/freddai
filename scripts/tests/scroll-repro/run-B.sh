#!/bin/bash
# Baseline set. Usage: NAME=B2 ./run-B.sh   (needs Vite on :14731; ~20fps capture; scale=live; 3 runs)
# Re-run for an after-run:  NAME=B3 ./run-B.sh   then compare with:  node r3.mjs B2-a:B3-a ... (see r3.mjs usage)
cd "$(dirname "$0")"
N=${NAME:-B2}; R=${RUNS:-3}; CI="--capture-interval-ms 33"
H='.studio-chief-thread .chat-transcript,.studio-right'; T='.thread-sheet-body .chat-transcript'
L() { echo "LOAD $1: $(uptime | sed 's/.*load averages*: //') vite-log-lines=$(wc -l < out/vite.log)" | tee -a out/$N-load.log; }
L start
node run.mjs --runs $R --name $N-idle-call0 --query 'view=home&call=0&scale=live' --scrollers "$H" --idle 10 $CI; L idle0
node run.mjs --runs $R --name $N-idle-call1 --query 'view=home&call=1&scale=live' --scrollers "$H" --idle 10 $CI; L idle1
node run.mjs --runs $R --name $N-a --query 'view=home&call=0&scale=live' --scrollers "$H" $CI; L a
node run.mjs --runs $R --name $N-b --query 'view=home&call=1&scale=live' --scrollers "$H" $CI; L b
node run.mjs --runs $R --name $N-c --query 'view=thread&call=0&scale=live' --scrollers "$T" $CI; L c
node run.mjs --runs $R --name $N-d --query 'view=thread&call=1&scale=live' --scrollers "$T" $CI; L d
