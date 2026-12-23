#!/bin/bash
# Round 3 A (re-run with executed-render counts, PerformedWork flag): idle + 66fps scroll variants. 20fps runs from pass 1 are in out/A-*-20fps*.json
cd "$(dirname "$0")"
H='.studio-chief-thread .chat-transcript,.studio-right'; T='.thread-sheet-body .chat-transcript'
R=${RUNS:-3}
node run.mjs --runs $R --name A-idle-call0 --query 'view=home&call=0&scale=live' --scrollers "$H" --idle 10
node run.mjs --runs $R --name A-idle-call1 --query 'view=home&call=1&scale=live' --scrollers "$H" --idle 10
node run.mjs --runs $R --name A-a --query 'view=home&call=0&scale=live' --scrollers "$H"
node run.mjs --runs $R --name A-b --query 'view=home&call=1&scale=live' --scrollers "$H"
node run.mjs --runs $R --name A-c --query 'view=thread&call=0&scale=live' --scrollers "$T"
node run.mjs --runs $R --name A-d --query 'view=thread&call=1&scale=live' --scrollers "$T"
