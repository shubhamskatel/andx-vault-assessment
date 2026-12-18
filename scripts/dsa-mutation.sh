#!/usr/bin/env bash
# Deliberate mutation of the indexed heap: in swap(), stop updating the index of one moved node.
# The tests must FAIL (invariant I2 and model comparison), proving they detect a stale index map.
# The original file is restored on exit. Usage: scripts/dsa-mutation.sh <backend-dir> <evidence-file>
set -uo pipefail
DIR=${1:-backend}
OUT=${2:-evidence/test/dsa-mutation.txt}
SRC="$DIR/src/scheduler/IndexedMinHeap.ts"
BACKUP=$(mktemp)
cp "$SRC" "$BACKUP"
trap 'cp "$BACKUP" "$SRC"; rm -f "$BACKUP"' EXIT
mkdir -p "$(dirname "$OUT")"

PATTERN='    this.pos.set(na.id, b);'
grep -qF "$PATTERN" "$SRC" || { echo "pattern not found; script out of date" | tee "$OUT"; exit 1; }
PAT="$PATTERN" perl -0pi -e 's/\Q$ENV{PAT}\E/    \/\/ MUTANT: index of the node moved down is not updated/' "$SRC"

{
  echo "===== MUTATION: swap() does not update pos for the node that moved down"
  diff "$BACKUP" "$SRC"
  echo "--- vitest scheduler.test.ts on mutant (expected: FAIL)"
} > "$OUT"

if (cd "$DIR" && npx vitest run test/scheduler.test.ts --reporter=default --outputFile.json=/dev/null 2>&1) > /tmp/dsa-mutant.log; then
  echo "RESULT: tests PASSED on the mutant -> suite too weak" | tee -a "$OUT"
  exit 1
fi
# Keep the first concrete failure messages: they show what a stale index does.
grep -E "I2:|I1:|AssertionError|expected .* to (deeply )?equal|Tests +[0-9]" /tmp/dsa-mutant.log | sed 's/\x1b\[[0-9;]*m//g' | head -12 >> "$OUT"
echo "RESULT: killed (tests failed as expected)" | tee -a "$OUT"

# Behavioural consequence on the mutant, without any invariant check: cancel removes the WRONG job.
{
  echo
  echo "--- behaviour on the mutant: upsert a(due 10), upsert b(due 5) [b sifts up past a], cancel b"
  (cd "$DIR" && node --no-warnings --input-type=module -e "
    import { IndexedMinHeap } from './src/scheduler/IndexedMinHeap.ts';
    const h = new IndexedMinHeap();
    h.upsert({ id: 'a', dueMs: 10, priority: 0 });
    h.upsert({ id: 'b', dueMs: 5, priority: 0 });
    console.log('cancel(b) ->', h.cancel('b'));
    console.log('remaining ->', JSON.stringify(h.entries()), '(correct: only a remains)');
  ") 2>&1
} >> "$OUT"
