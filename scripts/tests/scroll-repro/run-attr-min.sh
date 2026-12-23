#!/bin/bash
cd "$(dirname "$0")"; H='.studio-chief-thread .chat-transcript,.studio-right'; T='.thread-sheet-body .chat-transcript'; S=scale=live; NC=--no-capture
[ "$(/tmp/scr)" = "0" ] && { echo "no display"; exit 3; }
node run.mjs --runs 1 --name X-react-home0 --query "view=home&call=0&$S&cmdchurn=1&x=react,ids" --scrollers "$H" --idle 20 $NC
node run.mjs --runs 1 --name X-react-thread0 --query "view=thread&call=0&$S&x=react,ids" --scrollers "$T" --idle 20 $NC
node run.mjs --runs 1 --name X-office-wrap --query "view=home&call=0&$S&x=office,census" --scrollers "$H" --idle 10 $NC
node run.mjs --runs 1 --name X-office-pix --query "view=home&call=0&$S&x=pix,rive,census" --scrollers "$H" --idle 6 $NC
node run.mjs --runs 1 --name X-layout-home0 --query "view=home&call=0&$S&x=layout,listeners" --scrollers "$H" $NC
node run.mjs --runs 1 --name X-layout-thread0 --query "view=thread&call=0&$S&x=layout,listeners" --scrollers "$T" $NC
