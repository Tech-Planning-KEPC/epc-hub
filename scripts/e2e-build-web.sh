#!/usr/bin/env bash
# Build the web app for the E2E emulator suite into .emu-e2e-dist (never web/dist). The running hosting emulator
# serves the new files immediately, so this also works to pick up web changes without restarting the suite.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "$ROOT/scripts/e2e-env.sh"
cd "$ROOT/web"
VITE_USE_EMULATORS=true VITE_FIREBASE_PROJECT="$E2E_PROJECT" VITE_EMU_HOST=127.0.0.1 \
  VITE_EMU_AUTH_PORT=$E2E_AUTH_PORT VITE_EMU_FIRESTORE_PORT=$E2E_FIRESTORE_PORT \
  VITE_EMU_FUNCTIONS_PORT=$E2E_FUNCTIONS_PORT VITE_EMU_STORAGE_PORT=$E2E_STORAGE_PORT \
  "$ROOT/node_modules/.bin/vite" build --outDir "$ROOT/.emu-e2e-dist" --emptyOutDir --logLevel warn
