#!/bin/sh
# Builds the standalone variant files: base.css + the real Classic office bundle + page script inlined, no network.
# Usage: sh build.sh   (from design/mockups/desktop-spacing). Pass "office" to also re-bundle the real office component.
set -e
cd "$(dirname "$0")"
if [ "$1" = "office" ]; then
  npx --yes esbuild src/office-entry.tsx --bundle --minify --format=iife --jsx=automatic --outdir=src/_office --define:process.env.NODE_ENV='"production"'
  mv src/_office/office-entry.js src/office.js; mv src/_office/office-entry.css src/office.css; rmdir src/_office
fi
for n in 00-current 01-airy 02-compact 03-rhythm; do
  if [ -f "src/$n.src.html" ]; then node ../dashboard/kit/build.mjs "src/$n.src.html" "$n.html"; fi
done
