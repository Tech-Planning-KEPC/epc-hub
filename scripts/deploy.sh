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
# Design 6.9.6: after functions change, grant each Firestore-triggered service run.invoker for its trigger SA only.
# 6.9.4: then check ocrInfer's deployed URL against OCR_INFER_URL in functions/.env.<projectId> (written if changed;
# a changed value needs one more functions deploy). .firebaserc has no .js extension: read it as JSON, never require().
# Every step here keeps its WARN path reachable under `set -e` (a failing $(...) assignment would abort the script).
case "$ONLY" in
  all|functions)
    PROJECT_ID="$(node -e 'const r=JSON.parse(require("fs").readFileSync(".firebaserc","utf8"));console.log((r.projects||{})[process.argv[1]]||"")' "$ALIAS" || true)"
    if [ -n "$PROJECT_ID" ] && node scripts/infra/setup-project.cjs "$PROJECT_ID" --bind-eventarc; then :; else
      echo "WARN: --bind-eventarc did not finish; run it manually: node scripts/infra/setup-project.cjs <projectId> --bind-eventarc"
    fi
    OCR_RC=0
    if [ -n "$PROJECT_ID" ]; then node scripts/infra/setup-project.cjs "$PROJECT_ID" --ocr-url || OCR_RC=$?; else OCR_RC=1; fi
    case "$OCR_RC" in
      0) ;;
      3) echo "ACTION: OCR_INFER_URL changed in functions/.env.$PROJECT_ID; run: scripts/deploy.sh $ALIAS --only functions" ;;
      *) echo "WARN: --ocr-url did not finish; run it manually: node scripts/infra/setup-project.cjs <projectId> --ocr-url" ;;
    esac
    ;;
esac
rm -f firebase-debug.log
