#!/bin/bash
cd "$(dirname "$0")"; [ "$(/tmp/scr)" = "0" ] && { echo "no display"; exit 3; }
H='.studio-chief-thread .chat-transcript,.studio-right'; T='.thread-sheet-body .chat-transcript'; S=scale=live
echo "LOAD before B3: $(uptime | sed 's/.*load averages*: //')" > out/B3-load2.log
NAME=B3 ./run-B.sh > out/B3-run.log 2>&1
node run.mjs --runs 1 --name Y-react-home0 --query "view=home&call=0&$S&x=react" --scrollers "$H" --idle 20 --no-capture
node run.mjs --runs 1 --name Y-react-thread0 --query "view=thread&call=0&$S&x=react" --scrollers "$T" --idle 20 --no-capture
node run.mjs --runs 1 --name Y-office-wrap --query "view=home&call=0&$S&x=office" --scrollers "$H" --idle 10 --no-capture
node run.mjs --runs 1 --name Y-office-plain --query "view=home&call=0&$S&x=raf" --scrollers "$H" --idle 10 --no-capture
node run.mjs --runs 1 --name Y-office-pix --query "view=home&call=0&$S&x=pix" --scrollers "$H" --idle 6 --no-capture
mkdir -p out/after2
node run.mjs --runs 1 --name Y-shot-home --query "view=home&call=0&$S" --scrollers "$H" --shots out/after2/home-shots 2>&1 | tail -2
node run.mjs --runs 1 --name Y-shot-thread --query "view=thread&call=0&$S" --scrollers "$T" --shots out/after2/thread-shots 2>&1 | tail -2
