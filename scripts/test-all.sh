#!/usr/bin/env bash
# Run every test suite in parallel, each on its own emulator slot. Logs go to .test-logs/<suite>.log
# Usage: scripts/test-all.sh
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
mkdir -p .test-logs
declare -A SUITES=(
  [accounts]="1 npm test -w functions -- test/accounts"
  [codes]="2 npm test -w functions -- test/codes"
  [mail]="3 npm test -w functions -- test/mail"
  [rules]="4 npm test -w tests/rules"
  [claimant]="5 npm test -w functions -- test/claimant"
  [duplicates]="6 npm test -w functions -- test/duplicates"
  [claims]="7 npm test -w functions -- test/claims"
  [payments]="8 npm test -w functions -- test/payments"
  [jobs]="9 npm test -w functions -- test/jobs test/smoke test/lib"
  [ocr]="0 npm test -w functions -- test/ocr test/signatures"
)
pids=()
for s in "${!SUITES[@]}"; do
  ( scripts/emu-test.sh ${SUITES[$s]} > ".test-logs/$s.log" 2>&1; echo $? > ".test-logs/$s.rc" ) &
  pids+=($!)
done
wait "${pids[@]}"
fail=0
for s in $(printf '%s\n' "${!SUITES[@]}" | sort); do
  rc=$(cat ".test-logs/$s.rc")
  line=$(grep -E "Tests +[0-9]+" ".test-logs/$s.log" | tail -1 | sed 's/^ *//')
  printf "%-11s %s  %s\n" "$s" "$([ "$rc" = 0 ] && echo PASS || echo FAIL)" "$line"
  [ "$rc" = 0 ] || fail=1
done
exit $fail
