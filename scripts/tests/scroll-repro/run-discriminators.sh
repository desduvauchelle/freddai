#!/bin/bash
# Single-factor discriminators (each flips exactly one runtime switch vs its base variant). Needs the Vite server on $BASE.
cd "$(dirname "$0")"
H='.studio-chief-thread .chat-transcript,.studio-right'; T='.thread-sheet-body .chat-transcript'
R=${RUNS:-2}
node run.mjs --runs $R --name c-noanim --query 'view=thread&call=0&msgs=400&noanim=1' --scrollers "$T"
node run.mjs --runs $R --name c-slowcapture100ms --query 'view=thread&call=0&msgs=400' --scrollers "$T" --capture-interval-ms 100
node run.mjs --runs $R --name b-nolevels --query 'view=home&call=1&msgs=400&levels=0' --scrollers "$H"
node run.mjs --runs $R --name b-noscrollwrites --query 'view=home&call=1&msgs=400&noscrollwrites=1' --scrollers "$H"
node run.mjs --runs $R --name a-nocapture --query 'view=home&call=0&msgs=400' --scrollers "$H" --no-capture
node run.mjs --runs $R --name b-nocapture --query 'view=home&call=1&msgs=400' --scrollers "$H" --no-capture
node run.mjs --runs $R --name d-nocapture --query 'view=thread&call=1&msgs=400' --scrollers "$T" --no-capture
