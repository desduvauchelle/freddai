#!/bin/sh
# Rebuilds shots/contact-sheet.png (00 + the three variants at ~600px wide).
cd "$(dirname "$0")"
sed "s#file:///Users/denisduvauchelle/Documents/code/freddai/design/mockups/desktop-v4/#file://$PWD/#g" sheet.tpl.html > /tmp/_sheet.html
playwright screenshot --viewport-size=2492,470 --wait-for-timeout=800 "file:///tmp/_sheet.html" shots/contact-sheet.png >/dev/null 2>&1 && echo "sheet"
