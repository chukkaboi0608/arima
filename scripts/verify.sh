#!/usr/bin/env bash
# Development verification gate, run before every push (by .githooks/pre-push, or directly).
#
# Every check runs as its own command with its output redirected to a log file. Its exit status is captured BEFORE any
# output is shown or filtered, so no filter (grep, tail, ...) can mask a failure. The first failure stops the gate with a
# non-zero exit.
#
#   bash scripts/verify.sh              run all checks for the commits not yet on origin/main
#   bash scripts/verify.sh --self-test  prove the check runner cannot be masked by output filtering
set -uo pipefail

LOG_DIR=$(mktemp -d "${TMPDIR:-/tmp}/arima-verify.XXXXXX")
trap 'rm -rf "$LOG_DIR"' EXIT

# run_check NAME COMMAND [ARG...]: the command's own exit status decides. Output is only shown after the status is known.
run_check() {
  local name=$1; shift
  local log="$LOG_DIR/$name.log"
  "$@" >"$log" 2>&1
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "FAIL $name (exit $rc)"
    tail -n 40 "$log"
    return "$rc"
  fi
  echo "ok   $name"
  return 0
}

self_test() {
  local failures=0
  # A failing command whose output looks like success, shown through a filter: it must still be reported as failed.
  fake_failing_suite() { printf '# tests 657\n# pass 657\n# fail 0\nPREPUSH GATE: OK\n'; return 3; }
  if [ "${VERIFY_SELF_TEST_BREAK:-}" = "masked" ]; then
    # Deliberately broken runner (the masking pattern under test): a filter's status replaces the command's.
    # This is how 5989a86 and a526804 were pushed: the status of a pipe without pipefail is that of its LAST command.
    run_check() {
      local name=$1; shift
      set +o pipefail
      "$@" 2>&1 | tail -n 1 >/dev/null
      local rc=$?
      set -o pipefail
      echo "masked $name rc=$rc"
      return "$rc"
    }
  fi
  run_check self-test-failing fake_failing_suite >/dev/null
  local rc=$?
  if [ "$rc" -ne 3 ]; then echo "self-test: a failing check returned $rc, expected 3"; failures=$((failures + 1)); fi
  run_check self-test-passing true >/dev/null
  if [ $? -ne 0 ]; then echo 'self-test: a passing check was reported as failed'; failures=$((failures + 1)); fi
  # The gate as a whole stops non-zero at the first failure.
  ( run_check a true >/dev/null && run_check b fake_failing_suite >/dev/null && run_check c true >/dev/null )
  if [ $? -eq 0 ]; then echo 'self-test: a failing check did not fail the gate'; failures=$((failures + 1)); fi
  if [ "$failures" -ne 0 ]; then echo "self-test: FAILED ($failures)"; return 1; fi
  echo 'self-test: OK'
}

tracked_tree_clean() {
  # Verify exactly what is committed: refuse while tracked files have uncommitted changes.
  git diff --quiet && git diff --cached --quiet
}
build_fresh() { rm -rf dist && npm run -s build; }
unit_tests() { node --test dist/tests/*.test.js; }
range() { if git rev-parse -q --verify origin/main >/dev/null; then echo 'origin/main..HEAD'; else echo 'HEAD~1..HEAD'; fi; }
whitespace() { git diff --check "$(range | sed 's/\.\./ /' | cut -d' ' -f1)" HEAD; }
secrets() { git log -p "$(range)" | gitleaks stdin --no-banner --redact; }

main() {
  cd "$(git rev-parse --show-toplevel)" || return 1
  run_check self-test self_test &&
  run_check tracked-tree-clean tracked_tree_clean &&
  run_check typecheck npx tsc -p tsconfig.json --noEmit &&
  run_check build build_fresh &&
  run_check tests unit_tests &&
  run_check whitespace whitespace &&
  run_check secrets secrets
  local rc=$?
  if [ "$rc" -ne 0 ]; then echo "VERIFY: FAILED (exit $rc)"; return "$rc"; fi
  echo "VERIFY: OK ($(range))"
}

case "${1:-}" in
  --self-test) self_test ;;
  '') main ;;
  *) echo 'usage: scripts/verify.sh [--self-test]' >&2; exit 2 ;;
esac
