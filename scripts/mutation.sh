#!/usr/bin/env bash
# Deliberate-mutation check: break the vault in a known way, prove the test suite FAILS,
# then restore the original source (also restored on any exit via trap).
# Usage: scripts/mutation.sh <contracts-dir> <evidence-file>
set -uo pipefail
DIR=${1:-contracts}
OUT=${2:-evidence/test/mutation.txt}
SRC="$DIR/src/AndxVault.sol"
BACKUP=$(mktemp)
cp "$SRC" "$BACKUP"
restore() { cp "$BACKUP" "$SRC"; rm -f "$BACKUP"; }
trap restore EXIT

mkdir -p "$(dirname "$OUT")"
: > "$OUT"
overall=0

run_mutation() {
  local name=$1 pattern=$2 replacement=$3
  cp "$BACKUP" "$SRC"
  if ! grep -qF "$pattern" "$SRC"; then
    echo "MUTATION $name: pattern not found; script out of date" | tee -a "$OUT"
    overall=1
    return
  fi
  # Literal (non-regex) replacement of the first occurrence.
  PAT="$pattern" REP="$replacement" perl -0pi -e 's/\Q$ENV{PAT}\E/$ENV{REP}/' "$SRC"
  {
    echo "===== MUTATION: $name"
    echo "--- diff (original -> mutant)"
    diff "$BACKUP" "$SRC"
    echo "--- forge test on mutant (expected: FAIL)"
  } >> "$OUT"
  if (cd "$DIR" && forge test 2>&1) > /tmp/mutant.log; then
    echo "RESULT $name: tests PASSED on the mutant -> suite is too weak" | tee -a "$OUT"
    overall=1
  else
    grep -E "^\[FAIL|Suite result|Ran [0-9]+ test suites" /tmp/mutant.log >> "$OUT"
    echo "RESULT $name: killed (tests failed as expected)" | tee -a "$OUT"
  fi
  echo >> "$OUT"
}

# Required mutation: the owner nonce is never incremented -> signatures become replayable.
run_mutation "missing-nonce-increment" "nonces[auth.owner] = nonce + 1;" "// MUTANT: nonce increment removed"
# Extra: deadline check made exclusive -> deadline == block.timestamp wrongly rejected.
run_mutation "exclusive-deadline" "block.timestamp > auth.deadline" "block.timestamp >= auth.deadline"
# Extra: reentrancy guard removed from withdraw -> the armed callback receiver can re-enter.
run_mutation "no-reentrancy-guard-on-withdraw" "bytes calldata signature) external nonReentrant {" "bytes calldata signature) external {"

restore
trap - EXIT
echo "--- original restored; forge test on original (expected: PASS)" >> "$OUT"
if (cd "$DIR" && forge test 2>&1) > /tmp/orig.log; then
  grep -E "Ran [0-9]+ test suites" /tmp/orig.log >> "$OUT"
else
  echo "original suite FAILED after restore" | tee -a "$OUT"
  overall=1
fi
exit $overall
