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
# Design 9.10.1 B: firestore.rules is the production rule set (no dev exception). Only for a project on
# DEV_PROJECT_IDS (functions/src/lib/env.ts) whose functions/.env.<projectId> has ADMIN_TOTP=off do we build dev rules
# (marker filled) in build/ and deploy them through a generated config. The check uses the resolved project id.
PROJECT_ID="$(node -e 'const r=JSON.parse(require("fs").readFileSync(".firebaserc","utf8"));console.log((r.projects||{})[process.argv[1]]||"")' "$ALIAS")"
[ -n "$PROJECT_ID" ] || { echo "ERROR: alias $ALIAS has no project id in .firebaserc"; exit 1; }
MARKER='/*DEV_ADMIN_MFA_OFF*/'
EXCEPTION="|| acct().get('mfa', '') == 'off'"
grep -qF "$MARKER" firestore.rules || { echo "ERROR: firestore.rules lost the $MARKER marker"; exit 1; }
if grep -qF "acct().get('mfa'" firestore.rules; then echo "ERROR: firestore.rules must not contain the dev exception"; exit 1; fi
CONFIG_ARGS=()
IS_DEV="$(node -e 'console.log(require("./functions/lib/lib/env.js").isDevProject(process.argv[1]) ? "yes" : "no")' "$PROJECT_ID")"
if [ "$IS_DEV" = "yes" ] && grep -qx 'ADMIN_TOTP=off' "functions/.env.$PROJECT_ID" 2>/dev/null; then
  mkdir -p build/dev-rules
  node -e '
    const fs = require("fs");
    const [marker, exc] = process.argv.slice(1);
    fs.writeFileSync("build/dev-rules/firestore.rules", fs.readFileSync("firestore.rules", "utf8").replace(marker, exc));
    const cfg = JSON.parse(fs.readFileSync("firebase.json", "utf8"));
    cfg.firestore.rules = "build/dev-rules/firestore.rules";
    fs.writeFileSync("build/dev-rules/firebase.json", JSON.stringify(cfg, null, 2));
  ' "$MARKER" "$EXCEPTION"
  cp build/dev-rules/firebase.json firebase.dev-rules.json
  CONFIG_ARGS=(--config firebase.dev-rules.json)
  echo "Rules: DEV rule set (admin TOTP off) for $PROJECT_ID"
else
  echo "Rules: production rule set for $PROJECT_ID"
fi
case "$ONLY" in
  all) firebase deploy --project "$ALIAS" "${CONFIG_ARGS[@]}" --only firestore,storage,functions,hosting --force ;;
  rules) firebase deploy --project "$ALIAS" "${CONFIG_ARGS[@]}" --only firestore,storage --force ;;
  functions) firebase deploy --project "$ALIAS" --only functions --force ;;
  hosting) firebase deploy --project "$ALIAS" --only hosting ;;
esac
rm -f firebase.dev-rules.json
# Design 6.9.6: after functions change, grant each Firestore-triggered service run.invoker for its trigger SA only.
# 6.9.4: then check ocrInfer's deployed URL against OCR_INFER_URL in functions/.env.<projectId> (written if changed;
# a changed value needs one more functions deploy). .firebaserc has no .js extension: read it as JSON, never require().
# Every step here keeps its WARN path reachable under `set -e` (a failing $(...) assignment would abort the script).
case "$ONLY" in
  all|functions)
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
