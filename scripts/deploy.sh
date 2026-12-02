#!/usr/bin/env bash
# Deploy to a project alias from .firebaserc (dev | prod).  Usage: scripts/deploy.sh dev [--only functions|hosting|rules]
# Web build mode = alias (web/.env.<alias>); function env = functions/.env.<projectId>; firebase gets the project id.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT"
ALIAS="${1:?alias (dev|prod)}"; shift || true
ONLY="${2:-all}"; [ "${1:-}" = "--only" ] || ONLY=all
export PATH="$ROOT/node_modules/.bin:$HOME/.npm-global/bin:$PATH"
npm run build -w functions
case "$ONLY" in
  all|hosting) (cd web && npx tsc -p tsconfig.json && npx vite build --mode "$ALIAS") ;;
esac
# Design 9.10.1 B / 8.3.0 I6: firestore.rules is the production rule set (no dev exception). The alias is resolved ONCE
# to the real project id and every firebase call below uses --project "$PROJECT_ID" (never the alias again). Only for
# a project on DEV_PROJECT_IDS (functions/src/lib/env.ts) whose functions env has ADMIN_TOTP=off do we build dev rules
# (marker filled) in a per-run `mktemp -d` folder and deploy them through a generated config there. The ADMIN_TOTP
# value is read from the same files, with the same precedence, as the deployed functions read it
# (functions/.env, then functions/.env.$PROJECT_ID); an alias-named env file that sets it is refused as ambiguous.
PROJECT_ID="$(node -e 'const r=JSON.parse(require("fs").readFileSync(".firebaserc","utf8"));console.log((r.projects||{})[process.argv[1]]||"")' "$ALIAS")"
[ -n "$PROJECT_ID" ] || { echo "ERROR: alias $ALIAS has no project id in .firebaserc"; exit 1; }
[[ "$PROJECT_ID" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]] || { echo "ERROR: '$PROJECT_ID' is not a project id"; exit 1; }
echo "Target: alias $ALIAS -> project $PROJECT_ID"
# Effective value of a functions env key (dotenv lines KEY=VALUE, optional quotes; later files win).
functions_env() {
  node -e '
    const fs = require("fs");
    const [key, ...files] = process.argv.slice(1);
    let v = "";
    for (const f of files) {
      if (!fs.existsSync(f)) continue;
      for (const line of fs.readFileSync(f, "utf8").split(/\r?\n/)) {
        const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
        if (!m || m[1] !== key) continue;
        let val = m[2].trim();
        const q = val.match(/^(["'"'"'])(.*)\1$/);
        val = q ? q[2] : val.replace(/\s+#.*$/, "").trim();
        v = val;
      }
    }
    console.log(v);
  ' "$1" functions/.env "functions/.env.$PROJECT_ID"
}
if [ "$ALIAS" != "$PROJECT_ID" ] && [ -f "functions/.env.$ALIAS" ] && grep -qE '^\s*(export\s+)?ADMIN_TOTP\s*=' "functions/.env.$ALIAS"; then
  echo "ERROR: functions/.env.$ALIAS sets ADMIN_TOTP; put it only in functions/.env.$PROJECT_ID"; exit 1
fi
ADMIN_TOTP_VALUE="$(functions_env ADMIN_TOTP)"
MARKER='/*DEV_ADMIN_MFA_OFF*/'
EXCEPTION="|| acct().get('mfa', '') == 'off'"
grep -qF "$MARKER" firestore.rules || { echo "ERROR: firestore.rules lost the $MARKER marker"; exit 1; }
if grep -qF "acct().get('mfa'" firestore.rules; then echo "ERROR: firestore.rules must not contain the dev exception"; exit 1; fi
WORK="$(mktemp -d "${TMPDIR:-/tmp}/epc-deploy.XXXXXXXX")"
trap 'rm -rf "$WORK"' EXIT
DEV_RULES=no
IS_DEV="$(node -e 'console.log(require("./functions/lib/lib/env.js").isDevProject(process.argv[1]) ? "yes" : "no")' "$PROJECT_ID")"
if [ "$IS_DEV" = "yes" ] && [ "$ADMIN_TOTP_VALUE" = "off" ]; then
  # Only the Firestore section goes through the generated config (absolute paths, so the temp folder location does
  # not matter); everything else deploys with the repository firebase.json.
  node -e '
    const fs = require("fs");
    const path = require("path");
    const [marker, exc, work, root] = process.argv.slice(1);
    const src = fs.readFileSync(path.join(root, "firestore.rules"), "utf8");
    if (src.split(marker).length !== 2) throw new Error("marker must appear exactly once");
    fs.writeFileSync(path.join(work, "firestore.rules"), src.replace(marker, exc));
    const cfg = JSON.parse(fs.readFileSync(path.join(root, "firebase.json"), "utf8"));
    const out = { firestore: { rules: path.join(work, "firestore.rules"), indexes: path.join(root, cfg.firestore.indexes) } };
    fs.writeFileSync(path.join(work, "firebase.json"), JSON.stringify(out, null, 2));
  ' "$MARKER" "$EXCEPTION" "$WORK" "$ROOT"
  DEV_RULES=yes
  echo "Rules: DEV rule set (admin TOTP off) for $PROJECT_ID"
else
  [ "$ADMIN_TOTP_VALUE" = "off" ] && echo "NOTE: ADMIN_TOTP=off is ignored: $PROJECT_ID is not a listed dev project"
  echo "Rules: production rule set for $PROJECT_ID"
fi
# The dev rule set must never reach a project that is not on the dev list (re-checked right before deploying it).
deploy_dev_firestore() {
  [ "$DEV_RULES" = yes ] && [ "$IS_DEV" = yes ] || { echo "ERROR: dev rules for a non-dev project"; exit 1; }
  firebase deploy --project "$PROJECT_ID" --config "$WORK/firebase.json" --only firestore --force
}
case "$ONLY" in
  all)
    if [ "$DEV_RULES" = yes ]; then
      deploy_dev_firestore
      firebase deploy --project "$PROJECT_ID" --only storage,functions,hosting --force
    else
      firebase deploy --project "$PROJECT_ID" --only firestore,storage,functions,hosting --force
    fi
    ;;
  rules)
    if [ "$DEV_RULES" = yes ]; then
      deploy_dev_firestore
      firebase deploy --project "$PROJECT_ID" --only storage --force
    else
      firebase deploy --project "$PROJECT_ID" --only firestore,storage --force
    fi
    ;;
  functions) firebase deploy --project "$PROJECT_ID" --only functions --force ;;
  hosting) firebase deploy --project "$PROJECT_ID" --only hosting ;;
esac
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
