#!/bin/bash
# usage: ab.sh TAG NBUSY ENVVAR=VAL ...   : alternates baseline and variant, 3 pairs, 1 LONG run each, under NBUSY busy procs
TAG=$1; N=$2; shift 2   # BASE_ENV="K=V ..." (env for the baseline arm)
O=/Users/denisduvauchelle/Documents/voice-library/bench/smooth
HERE="$(cd "$(dirname "$0")" && pwd)"
for i in 1 2 3; do
  env -u TTS_QOS $BASE_ENV "$HERE/loadrun.sh" ${TAG}_base_$i $N LONG 1
  env "$@" "$HERE/loadrun.sh" ${TAG}_var_$i $N LONG 1
done
