#!/bin/bash
# Parked-inbox after-numbers. NAME=C2 ./run-C2.sh ; report: node c2.mjs C2
cd "$(dirname "$0")"; N=${NAME:-C2}; R=${RUNS:-2}; CI="--capture-interval-ms 33"
H='.studio-chief-thread .chat-transcript,.studio-right'
for inb in 2500 300; do for call in 0 1; do
  node run.mjs --runs $R --name $N-$inb-idle-call$call --query "view=home&call=$call&scale=live&inbox=$inb" --scrollers "$H" --idle 10 $CI
  node run.mjs --runs $R --name $N-$inb-scroll-call$call --query "view=home&call=$call&scale=live&inbox=$inb" --scrollers "$H" $CI
  echo "LOAD $inb call$call: $(uptime | sed 's/.*load averages*: //')" | tee -a out/$N-load.log
done; done
