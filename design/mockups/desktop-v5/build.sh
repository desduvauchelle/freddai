#!/bin/sh
# Builds the standalone variant files (CSS + real Classic office bundle + page script inlined, no network).
# Usage: sh build.sh   (from design/mockups/desktop-v5). Reuses the shared inliner in ../dashboard/kit/build.mjs.
set -e
cd "$(dirname "$0")"
for n in 00-current 01-crisp 02-friendly 03-split; do
  if [ -f "src/$n.src.html" ] && { [ "$n" = 00-current ] || [ -f "$n.css" ]; }; then node ../dashboard/kit/build.mjs "src/$n.src.html" "$n.html"; fi
done
