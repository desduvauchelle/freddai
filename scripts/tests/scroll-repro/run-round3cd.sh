#!/bin/bash
# Round 3 C (parked Scout inbox) and D (office7 canvas). Needs Vite on :14731.
cd "$(dirname "$0")"
H='.studio-chief-thread .chat-transcript,.studio-right'
R=${RUNS:-2}
B='view=home&scale=live'
node run.mjs --runs $R --name C-idle-call0 --query "$B&call=0&inbox=2500" --scrollers "$H" --idle 10
node run.mjs --runs $R --name C-idle-call1 --query "$B&call=1&inbox=2500" --scrollers "$H" --idle 10
node run.mjs --runs $R --name C-scroll-call0 --query "$B&call=0&inbox=2500" --scrollers "$H"
node run.mjs --runs $R --name C-scroll-call1 --query "$B&call=1&inbox=2500" --scrollers "$H"
node run.mjs --runs 1 --name C-grow --query "$B&call=0&inbox=2500&grow=40&syncms=5000" --scrollers "$H" --idle 40
node run.mjs --runs 1 --name C-grow-churn --query "$B&call=0&inbox=2500&grow=40&syncms=5000&churn=1" --scrollers "$H" --idle 40
node run.mjs --runs 3 --name D-office-on --query "$B&call=0" --scrollers "$H" --idle 10
node run.mjs --runs 3 --name D-office-paused --query "$B&call=0&officepause=1" --scrollers "$H" --idle 10
