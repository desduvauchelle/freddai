#!/bin/bash
cd "$(dirname "$0")"; N=B2; R=3; CI="--capture-interval-ms 33"
H='.studio-chief-thread .chat-transcript,.studio-right'; T='.thread-sheet-body .chat-transcript'
L() { echo "LOAD $1: $(uptime | sed 's/.*load averages*: //')" | tee -a out/$N-load.log; }
node run.mjs --runs $R --name $N-b --query 'view=home&call=1&scale=live' --scrollers "$H" $CI; L b
node run.mjs --runs $R --name $N-c --query 'view=thread&call=0&scale=live' --scrollers "$T" $CI; L c
node run.mjs --runs $R --name $N-d --query 'view=thread&call=1&scale=live' --scrollers "$T" $CI; L d
