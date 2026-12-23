#!/bin/sh
# Builds the standalone variant files (CSS + real Classic office bundle + page script inlined, no network).
# Usage: sh build.sh   (from design/mockups/desktop-aesthetics). Reuses the office bundle copied from desktop-spacing.
set -e
cd "$(dirname "$0")"
for n in 00-current 01-soft 02-editorial 03-dusk; do
  if [ -f "src/$n.src.html" ]; then node ../dashboard/kit/build.mjs "src/$n.src.html" "$n.html"; fi
done
