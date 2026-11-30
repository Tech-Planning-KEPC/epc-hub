#!/usr/bin/env bash
# Run a command against private Firebase emulators (auth, firestore, storage).
# Usage: scripts/emu-test.sh <slot 0-9> <command...>
# Each slot gets its own ports so parallel runs don't collide. Project is demo-epc-<slot> (offline, no real project).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SLOT="${1:?slot}"; shift
BASE=$((20000 + SLOT * 20))
CFG="$ROOT/.emu-$SLOT.json"
cat > "$CFG" <<JSON
{
  "firestore": { "rules": "firestore.rules", "indexes": "firestore.indexes.json" },
  "storage": { "rules": "storage.rules" },
  "emulators": {
    "auth": { "port": $((BASE + 1)) },
    "firestore": { "port": $((BASE + 2)), "websocketPort": $((BASE + 3)) },
    "storage": { "port": $((BASE + 4)) },
    "hub": { "port": $((BASE + 5)) },
    "logging": { "port": $((BASE + 6)) },
    "eventarc": { "port": $((BASE + 7)) },
    "tasks": { "port": $((BASE + 8)) },
    "ui": { "enabled": false },
    "singleProjectMode": true
  }
}
JSON
export PATH="$ROOT/node_modules/.bin:$HOME/.npm-global/bin:$PATH"
export LINK_SIGNING_KEY="test-link-signing-key-not-secret"
export MAIL_MODE=sandbox
export GCLOUD_PROJECT="demo-epc-$SLOT"
export FIREBASE_STORAGE_BUCKET="demo-epc-$SLOT.appspot.com"
export EMU_SLOT="$SLOT"
# Storage emulator keeps blobs under os.tmpdir(); separate it per slot so parallel runs do not delete each other's files.
export TMPDIR="$ROOT/.emu-tmp-$SLOT"
mkdir -p "$TMPDIR"
cd "$ROOT"
CMD="$(printf '%q ' "$@")"
exec firebase emulators:exec --only auth,firestore,storage --project "demo-epc-$SLOT" --config "$CFG" "cd $ROOT && $CMD"
