#!/bin/bash
# Round 3 A: AFTER-fix measurements, scale=live, same script/settings as round 2 (L-a..L-d, L-idle-*). Needs Vite on :14731.
cd "$(dirname "$0")"
H='.studio-chief-thread .chat-transcript,.studio-right'; T='.thread-sheet-body .chat-transcript'
R=${RUNS:-3}
node run.mjs --runs $R --name A-idle-call0 --query 'view=home&call=0&scale=live' --scrollers "$H" --idle 10
node run.mjs --runs $R --name A-idle-call1 --query 'view=home&call=1&scale=live' --scrollers "$H" --idle 10
for v in "a|view=home&call=0|$H" "b|view=home&call=1|$H" "c|view=thread&call=0|$T" "d|view=thread&call=1|$T"; do
  IFS='|' read n q s <<< "$v"
  node run.mjs --runs $R --name A-$n --query "$q&scale=live" --scrollers "$s"                                   # ~66 fps capture (like-for-like with round 2)
  node run.mjs --runs $R --name A-$n-20fps --query "$q&scale=live" --scrollers "$s" --capture-interval-ms 33  # ~20 fps capture
done
