#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
# pnpm maintains workspace node_modules as symlinks. Stage a self-contained Node runtime dependency tree for Tauri.
destination=target/whatsapp-runtime
mkdir -p "$destination"
cp packages/whatsapp/{package.json,package-lock.json,bridge.mjs,channel.mjs,groups.mjs} "$destination/"
npm ci --prefix "$destination" --workspaces=false --ignore-scripts --no-audit
(cd "$destination" && node --input-type=module -e "import '@whiskeysockets/baileys'; import 'pino'; import 'qrcode'")
