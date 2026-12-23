#!/bin/bash
# Attribution + discriminator runs (WKWebView runner). Usage: ./run-attr.sh <group>   groups: react layout raf office css disc all
# Needs Vite (HMR off) on :14731 and a display. Attribution runs use --no-capture (xprobe perturbs timing: counts/sites only, never compare with B2).
cd "$(dirname "$0")"
H='.studio-chief-thread .chat-transcript,.studio-right'; T='.thread-sheet-body .chat-transcript'
S='scale=live'; CI='--capture-interval-ms 33'; NC='--no-capture'
L() { echo "LOAD $1: $(uptime | sed 's/.*load averages*: //')" | tee -a out/X-load.log; }
run() { node run.mjs "$@" | grep -E "^(errors|ERRORS|  )" ; }
g=${1:-all}
if [[ $g == react || $g == all ]]; then
  run --runs 1 --name X-react-home0 --query "view=home&call=0&$S&cmdchurn=1&x=react,ids" --scrollers "$H" --idle 25 $NC
  run --runs 1 --name X-react-thread0 --query "view=thread&call=0&$S&cmdchurn=1&x=react,ids" --scrollers "$T" --idle 25 $NC
  run --runs 1 --name X-react-home1 --query "view=home&call=1&$S&x=react" --scrollers "$H" --idle 15 $NC
  run --runs 1 --name X-react-thread1 --query "view=thread&call=1&$S&x=react" --scrollers "$T" --idle 15 $NC; L react
fi
if [[ $g == layout || $g == all ]]; then
  run --runs 1 --name X-layout-home0 --query "view=home&call=0&$S&x=layout,listeners,gaps" --scrollers "$H" $NC
  run --runs 1 --name X-layout-thread0 --query "view=thread&call=0&$S&x=layout,listeners,gaps" --scrollers "$T" $NC
  run --runs 1 --name X-layout-idle-home0 --query "view=home&call=0&$S&x=layout,listeners" --scrollers "$H" --idle 10 $NC
  run --runs 1 --name X-layout-idle-thread0 --query "view=thread&call=0&$S&x=layout,listeners" --scrollers "$T" --idle 10 $NC
  run --runs 1 --name X-layout-home1 --query "view=home&call=1&$S&x=layout,listeners,gaps" --scrollers "$H" $NC
  run --runs 1 --name X-layout-thread1 --query "view=thread&call=1&$S&x=layout,listeners,gaps" --scrollers "$T" $NC; L layout
fi
if [[ $g == raf || $g == all ]]; then
  for v in "home0:view=home&call=0:$H" "home1:view=home&call=1:$H" "thread0:view=thread&call=0:$T" "thread1:view=thread&call=1:$T"; do
    n=${v%%:*}; r=${v#*:}; q=${r%%:*}; sc=${r#*:}
    run --runs 1 --name X-raf-$n --query "$q&$S&x=raf,timers" --scrollers "$sc" --idle 10 $NC
  done; L raf
fi
if [[ $g == office || $g == all ]]; then
  run --runs 1 --name X-office-wrap --query "view=home&call=0&$S&x=office,census" --scrollers "$H" --idle 10 $NC
  run --runs 1 --name X-office-pix --query "view=home&call=0&$S&x=pix,rive,census" --scrollers "$H" --idle 6 $NC
  run --runs 1 --name X-office-pix-thread --query "view=thread&call=0&$S&x=rive,census" --scrollers "$T" --idle 6 $NC; L office
fi
if [[ $g == css || $g == all ]]; then
  for c in ctrl noanim noinf; do
    cq=""; [[ $c != ctrl ]] && cq="&css=$c"
    run --runs 3 --name X-css-$c-idle --query "view=home&call=0&$S&x=gaps$cq" --scrollers "$H" --idle 10 $CI
    run --runs 3 --name X-css-$c-scroll --query "view=home&call=0&$S&x=gaps$cq" --scrollers "$H" $CI; L css-$c
  done
fi
if [[ $g == disc || $g == all ]]; then
  for c in ctrl containrows containtiles noshadow hidecanvasv hidecanvasd hidesvg; do
    cq=""; [[ $c != ctrl ]] && cq="&css=$c"
    run --runs 2 --name X-disc-home-$c --query "view=home&call=0&$S&x=gaps$cq" --scrollers "$H" $CI
    run --runs 2 --name X-disc-thread-$c --query "view=thread&call=0&$S&x=gaps$cq" --scrollers "$T" $CI; L disc-$c
  done
fi
