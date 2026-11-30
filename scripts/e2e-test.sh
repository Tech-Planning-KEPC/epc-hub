#!/usr/bin/env bash
# Run the Playwright E2E tests against a fresh emulator suite (started and stopped here).
# Usage: scripts/e2e-test.sh [playwright args...]   e.g. scripts/e2e-test.sh --project=phone
# Against an already running suite (scripts/e2e-emulators.sh in another terminal): npm test -w tests/e2e
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
source "$ROOT/scripts/e2e-env.sh"
mkdir -p .test-logs
scripts/e2e-emulators.sh > .test-logs/e2e-emulators.log 2>&1 &
PID=$!
cleanup() { kill $PID 2>/dev/null; wait $PID 2>/dev/null; }
trap cleanup EXIT INT TERM
for i in $(seq 1 400); do
  grep -q "E2E emulators ready" .test-logs/e2e-emulators.log 2>/dev/null && break
  kill -0 $PID 2>/dev/null || { echo "emulator startup failed, see .test-logs/e2e-emulators.log"; tail -40 .test-logs/e2e-emulators.log; exit 1; }
  sleep 1
done
npm test -w tests/e2e -- "$@"
