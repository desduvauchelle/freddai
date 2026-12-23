#!/bin/sh
# Usage: sh shoot.sh [names...]  -> shots/NAME.png at 2016x1398
cd "$(dirname "$0")"
for n in ${@:-00-current 01-colour-block 02-mission-control 03-retro-desktop}; do
  playwright screenshot --viewport-size=2016,1398 --wait-for-timeout=1500 "file://$PWD/$n.html" "shots/$n.png" >/dev/null 2>&1 && echo "shot $n"
done
