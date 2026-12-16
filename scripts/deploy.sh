#!/usr/bin/env bash
# Deploy to a project alias from .firebaserc (dev | prod).
#   scripts/deploy.sh <alias> [--only all|functions|hosting|rules] [--locked] [--repair-live-mismatch]
# Web build mode = alias (web/.env.<alias>); function env = functions/.env.<projectId>; firebase gets the project id.
#
# Design 9.10.2 F (1.26): Firestore rules and Functions of every project that is NOT a listed dev project go only
# through the locked path (scripts/ops/deploy-locked.ts): ops lock settings/opsLock, one target at a time, rules by the
# Rules REST API with a 600 s token of a per-run service account, functions by the Firebase CLI pinned to that
# account, results from the real state, settings/liveRelease after the read-only check. A production deploy needs the
# dev record verifiedReleases/{commit} (scripts/verify-session-judgment) and a reproducible local packaging tree hash.
# A dev project uses the plain CLI unless --locked (to exercise the locked path in dev, 9.10.2 H).
# Hosting, Firestore indexes and Storage rules are not security-relevant here and keep using the CLI.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT"
ALIAS="${1:?alias (dev|prod)}"; shift || true
ONLY=all; LOCKED_FLAG=no; REPAIR=""
while [ $# -gt 0 ]; do
  case "$1" in
    --only) ONLY="${2:?--only needs a value}"; shift 2 ;;
    --locked) LOCKED_FLAG=yes; shift ;;
    --repair-live-mismatch) REPAIR="--repair-live-mismatch"; shift ;;
    *) echo "ERROR: unknown argument $1"; exit 1 ;;
  esac
done
case "$ONLY" in all|functions|hosting|rules) ;; *) echo "ERROR: --only must be all, functions, hosting or rules"; exit 1 ;; esac
export PATH="$ROOT/node_modules/.bin:$HOME/.npm-global/bin:$PATH"
# scripts/ops/*.ts run directly on Node (type stripping: Node 22.18+ / 23.6+).
node -e 'process.exit(process.features.typescript ? 0 : 1)' || { echo "ERROR: Node $(node -v) cannot run scripts/ops/*.ts; use Node 22.18 or later"; exit 1; }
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
# Rollback floor (9.10.2 F 되돌리기 하한) and the production-source checks: firestore.rules must call sessionAlive(,
# carry the /*DEV_ADMIN_MFA_OFF*/ marker exactly once and no dev exception; the functions build must have the
# SESSION_JUDGMENT_VERSION constant. Checked for every deploy that touches rules or functions.
case "$ONLY" in
  all|functions|rules) node scripts/ops/deploy-helpers.ts floor-check ;;
esac
WORK="$(mktemp -d "${TMPDIR:-/tmp}/epc-deploy.XXXXXXXX")"
trap 'rm -rf "$WORK"' EXIT
DEV_RULES=no
IS_DEV="$(node -e 'console.log(require("./functions/lib/lib/env.js").isDevProject(process.argv[1]) ? "yes" : "no")' "$PROJECT_ID")"
if [ "$IS_DEV" = "yes" ] && [ "$ADMIN_TOTP_VALUE" = "off" ]; then
  # Only the Firestore section goes through the generated config (absolute paths, so the temp folder location does
  # not matter); everything else deploys with the repository firebase.json. The transform lives in
  # scripts/ops/lib/rulesSource.ts so verify-session-judgment recomputes exactly the same text.
  node scripts/ops/deploy-helpers.ts dev-rules "$WORK"
  DEV_RULES=yes
  echo "Rules: DEV rule set (admin TOTP off) for $PROJECT_ID"
else
  [ "$ADMIN_TOTP_VALUE" = "off" ] && echo "NOTE: ADMIN_TOTP=off is ignored: $PROJECT_ID is not a listed dev project"
  echo "Rules: production rule set for $PROJECT_ID"
fi
# 9.10.2 F 2: the deployed functions carry SESSION_JUDGMENT_VERSION copied from the build constant.
case "$ONLY" in
  all|functions) node scripts/ops/deploy-helpers.ts judgment-env "$PROJECT_ID" "$ALIAS" ;;
esac
# Locked path: always for a non-dev project; for a dev project only with --locked.
LOCKED=no
if [ "$IS_DEV" != "yes" ] || [ "$LOCKED_FLAG" = yes ]; then LOCKED=yes; fi
[ -n "$REPAIR" ] && [ "$LOCKED" != yes ] && { echo "ERROR: --repair-live-mismatch applies only to the locked path"; exit 1; }
# The dev rule set must never reach a project that is not on the dev list (re-checked right before deploying it).
deploy_dev_firestore() {
  [ "$DEV_RULES" = yes ] && [ "$IS_DEV" = yes ] || { echo "ERROR: dev rules for a non-dev project"; exit 1; }
  firebase deploy --project "$PROJECT_ID" --config "$WORK/firebase.json" --only firestore --force
}
deploy_locked() { # $1 = all|rules|functions
  local extra=()
  [ "$DEV_RULES" = yes ] && { [ "$IS_DEV" = yes ] || { echo "ERROR: dev rules for a non-dev project"; exit 1; }; extra+=(--dev-rules-file "$WORK/firestore.rules"); }
  [ -n "$REPAIR" ] && extra+=("$REPAIR")
  node scripts/ops/deploy-locked.ts --project "$PROJECT_ID" --alias "$ALIAS" --only "$1" ${extra[@]+"${extra[@]}"}
}
# --only rules / --only functions on the locked path: deploy-locked refuses (before taking the lock, exit 1) unless the
# part NOT deployed already matches this commit's record, because the post-deploy check verifies everything against
# it. On refusal run the full deploy: scripts/deploy.sh <alias>.
if [ "$LOCKED" = yes ]; then
  echo "Functions/Firestore rules: locked path (9.10.2 F)"
  case "$ONLY" in
    all)
      deploy_locked all
      firebase deploy --project "$PROJECT_ID" --only firestore:indexes,storage,hosting --force
      ;;
    rules)
      deploy_locked rules
      firebase deploy --project "$PROJECT_ID" --only firestore:indexes,storage --force
      ;;
    functions) deploy_locked functions ;;
    hosting) firebase deploy --project "$PROJECT_ID" --only hosting ;;
  esac
else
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
fi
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
