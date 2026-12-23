#!/bin/sh
# Builds the standalone variant files (CSS + real Classic office bundle + page script inlined, no network).
# Usage: sh build.sh   (from design/mockups/desktop-v3). Reuses the shared inliner in ../dashboard/kit/build.mjs.
set -e
cd "$(dirname "$0")"
for n in 00-current 01-plates 02-native 03-ledger; do
  if [ -f "src/$n.src.html" ]; then node ../dashboard/kit/build.mjs "src/$n.src.html" "$n.html"; fi
done
