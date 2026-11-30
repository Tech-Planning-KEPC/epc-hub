#!/usr/bin/env bash
# Deploy to a project alias from .firebaserc (dev | prod).  Usage: scripts/deploy.sh dev [--only functions|hosting|rules]
# Web build mode = alias (web/.env.<alias>); function env = functions/.env.<projectId>.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT"
ALIAS="${1:?alias (dev|prod)}"; shift || true
ONLY="${2:-all}"; [ "${1:-}" = "--only" ] || ONLY=all
export PATH="$ROOT/node_modules/.bin:$HOME/.npm-global/bin:$PATH"
npm run build -w functions
case "$ONLY" in
  all|hosting) (cd web && npx tsc -p tsconfig.json && npx vite build --mode "$ALIAS") ;;
esac
case "$ONLY" in
  all) firebase deploy --project "$ALIAS" --only firestore,storage,functions,hosting --force ;;
  rules) firebase deploy --project "$ALIAS" --only firestore,storage --force ;;
  functions) firebase deploy --project "$ALIAS" --only functions --force ;;
  hosting) firebase deploy --project "$ALIAS" --only hosting ;;
esac
rm -f firebase-debug.log
