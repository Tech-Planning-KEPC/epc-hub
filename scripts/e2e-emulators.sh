#!/usr/bin/env bash
# Full emulator suite for the Playwright E2E tests (tests/e2e). Runs in the foreground until Ctrl-C.
# Usage: scripts/e2e-emulators.sh
#   - builds functions and the web app (into .emu-e2e-dist, NOT web/dist, so a deploy never ships emulator config)
#   - starts auth, firestore, storage, functions and hosting on ports 21000+ (project demo-epc-e2e)
#   - seeds codes, settings and the E2E accounts, then writes e2eMeta/ready (tests wait for it)
# Ports (21000 + n): auth 1, firestore 2 (ws 3), storage 4, hub 5, logging 6, eventarc 7, tasks 8, functions 9, hosting 10.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
source "$ROOT/scripts/e2e-env.sh"

export PATH="$ROOT/node_modules/.bin:$HOME/.npm-global/bin:$PATH"

echo "== build functions"
npm run build -w functions >/dev/null
echo "== build web (emulator config)"
scripts/e2e-build-web.sh

CFG="$ROOT/.emu-e2e.json"
cat > "$CFG" <<JSON
{
  "functions": [{ "source": "functions", "codebase": "default", "runtime": "nodejs22",
    "ignore": ["node_modules", "test", "src", "*.log", "vitest.config.mts"] }],
  "firestore": { "rules": "firestore.rules", "indexes": "firestore.indexes.json" },
  "storage": { "rules": "storage.rules" },
  "hosting": { "public": ".emu-e2e-dist", "rewrites": [{ "source": "**", "destination": "/index.html" }] },
  "emulators": {
    "auth": { "port": $E2E_AUTH_PORT },
    "firestore": { "port": $E2E_FIRESTORE_PORT, "websocketPort": $((E2E_BASE + 3)) },
    "storage": { "port": $E2E_STORAGE_PORT },
    "hub": { "port": $((E2E_BASE + 5)) },
    "logging": { "port": $((E2E_BASE + 6)) },
    "eventarc": { "port": $((E2E_BASE + 7)) },
    "tasks": { "port": $((E2E_BASE + 8)) },
    "functions": { "port": $E2E_FUNCTIONS_PORT },
    "hosting": { "port": $E2E_WEB_PORT },
    "ui": { "enabled": false },
    "singleProjectMode": true
  }
}
JSON

# Function runtime env (the functions emulator passes its own environment to the runtime).
export LINK_SIGNING_KEY="$E2E_LINK_SIGNING_KEY"
export MAIL_MODE=sandbox
export APP_BASE_URL="$E2E_WEB_URL"
export TMPDIR="$ROOT/.emu-tmp-e2e"
export METADATA_SERVER_DETECTION=none
mkdir -p "$TMPDIR"

# Secrets declared by functions (LINK_SIGNING_KEY) are read from functions/.secret.local by the emulator; without
# it the emulator calls the real Secret Manager on every invocation (403 for demo projects, slow). Created only
# if absent, and removed again on exit only if this script created it.
SECRET_LOCAL="$ROOT/functions/.secret.local"
OWN_SECRET=0
if [ ! -e "$SECRET_LOCAL" ]; then
  printf 'LINK_SIGNING_KEY=%s\nTXN_MATCH_KEY=%s\n' "$E2E_LINK_SIGNING_KEY" "e2e-txn-match-key-not-secret-0000" > "$SECRET_LOCAL"
  OWN_SECRET=1
fi

firebase emulators:start --project "$E2E_PROJECT" --config "$CFG" &
EMU_PID=$!
cleanup() {
  kill $EMU_PID 2>/dev/null || true
  wait $EMU_PID 2>/dev/null || true
  if [ "$OWN_SECRET" = 1 ]; then rm -f "$SECRET_LOCAL"; fi
}
trap cleanup EXIT INT TERM

echo "== waiting for emulators"
for i in $(seq 1 240); do
  if curl -sf "http://127.0.0.1:$E2E_WEB_PORT/" >/dev/null 2>&1 \
    && curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$E2E_FUNCTIONS_PORT/$E2E_PROJECT/us-west1/getMyAccount" | grep -qv 000; then
    break
  fi
  kill -0 $EMU_PID 2>/dev/null || { echo "emulators exited"; exit 1; }
  sleep 1
done

export FIRESTORE_EMULATOR_HOST="127.0.0.1:$E2E_FIRESTORE_PORT"
export FIREBASE_AUTH_EMULATOR_HOST="127.0.0.1:$E2E_AUTH_PORT"
export FIREBASE_STORAGE_EMULATOR_HOST="127.0.0.1:$E2E_STORAGE_PORT"
export GCLOUD_PROJECT="$E2E_PROJECT"
echo "== seed codes / settings / accounts"
node scripts/seed-codes.ts --project "$E2E_PROJECT" --csv seed/account-codes.csv
node scripts/seed-settings.ts --project "$E2E_PROJECT" --app-base-url "$E2E_WEB_URL"
node tests/e2e/setup/seed-accounts.ts
echo "== warm up the functions runtime"
for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{"data":{}}' \
    "http://127.0.0.1:$E2E_FUNCTIONS_PORT/$E2E_PROJECT/us-west1/getPublicCodes" || true)
  [ "$code" = 200 ] && break
  sleep 1
done
echo "== E2E emulators ready: $E2E_WEB_URL"
wait $EMU_PID
