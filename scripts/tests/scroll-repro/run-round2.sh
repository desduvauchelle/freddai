#!/bin/bash
# Round 2 matrix. Needs the Vite server on $BASE (default http://127.0.0.1:14731).
cd "$(dirname "$0")"
H='.studio-chief-thread .chat-transcript,.studio-right'; T='.thread-sheet-body .chat-transcript'
QUIET='hang=commander_state,commander_proposals,boards_list,companion_devices,scout_auto_proposals,day_summary,whatsapp_control&poll=0'
R=${RUNS:-2}
# idle (no scrolling), live scale
node run.mjs --runs $R --name L-idle-call0 --query 'view=home&call=0&scale=live' --scrollers "$H" --idle 10
node run.mjs --runs $R --name L-idle-call1 --query 'view=home&call=1&scale=live' --scrollers "$H" --idle 10
# default scale, with attribution (round-1 variants a-d re-run with the round-2 probe)
node run.mjs --runs $R --name r2-a --query 'view=home&call=0' --scrollers "$H"
node run.mjs --runs $R --name r2-b --query 'view=home&call=1' --scrollers "$H"
node run.mjs --runs $R --name r2-c --query 'view=thread&call=0' --scrollers "$T"
node run.mjs --runs $R --name r2-d --query 'view=thread&call=1' --scrollers "$T"
# live scale scroll
node run.mjs --runs $R --name L-a --query 'view=home&call=0&scale=live' --scrollers "$H"
node run.mjs --runs $R --name L-b --query 'view=home&call=1&scale=live' --scrollers "$H"
node run.mjs --runs $R --name L-c --query 'view=thread&call=0&scale=live' --scrollers "$T"
node run.mjs --runs $R --name L-d --query 'view=thread&call=1&scale=live' --scrollers "$T"
# idle polling disabled (host silent + polled IPC never answers)
node run.mjs --runs $R --name Q-a --query "view=home&call=0&scale=live&$QUIET" --scrollers "$H"
node run.mjs --runs $R --name Q-b --query "view=home&call=1&levels=0&scale=live&$QUIET" --scrollers "$H"
node run.mjs --runs $R --name r2q-a --query "view=home&call=0&$QUIET" --scrollers "$H"
# capture-rate confound: c and d at ~30 fps (33 ms) vs the default ~80 fps runs r2-c / r2-d
node run.mjs --runs $R --name r2-c-30fps --query 'view=thread&call=0' --scrollers "$T" --capture-interval-ms 33
node run.mjs --runs $R --name r2-d-30fps --query 'view=thread&call=1' --scrollers "$T" --capture-interval-ms 33
# whiteout test with the compositor capture OFF (WKWebView.takeSnapshot every 400 ms + heartbeat)
node run.mjs --runs $R --name W-nocap-a --query 'view=home&call=0' --scrollers "$H" --no-capture --snap
node run.mjs --runs $R --name W-nocap-d --query 'view=thread&call=1' --scrollers "$T" --no-capture --snap
