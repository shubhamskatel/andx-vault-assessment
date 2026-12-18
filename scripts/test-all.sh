#!/usr/bin/env bash
# Runs every automated suite inside the tools container. Exits nonzero on the first failure.
# Machine-readable outputs go to evidence/test/ (mounted from the host).
set -euo pipefail
cd /repo
mkdir -p evidence/test

section() { printf '\n===== %s =====\n' "$1"; }

section "contracts: forge build"
(cd contracts && forge build --sizes) | tee evidence/test/forge-build.txt
section "contracts: forge test (unit + fuzz + invariants)"
mkdir -p contracts/test-results
(cd contracts && forge test --json) > evidence/test/forge-test.json
# Counters are taken from the second (human-readable) run only, so they are not double counted.
rm -f contracts/test-results/invariant-counts.log
(cd contracts && forge test) | tee evidence/test/forge-test.txt
# Sum per-run invariant success counters (one line per run, written by afterInvariant).
awk '{for(i=2;i<=NF;i++){split($i,kv,"="); split(kv[2],ab,"/"); sum[kv[1]]+=ab[1]; if(ab[2]!="") den[kv[1]]+=ab[2]}}
     END{printf "invariant_runs_logged=%d\n",NR; for(k in sum) printf "%s=%d%s\n",k,sum[k],(k in den?"/"den[k]:"")}' \
  contracts/test-results/invariant-counts.log | sort | tee evidence/test/invariant-counts.txt

section "contracts: deliberate mutations (each must make the suite fail)"
bash scripts/mutation.sh contracts evidence/test/mutation.txt

section "backend: typecheck"
(cd backend && npx tsc --noEmit -p tsconfig.json)

section "backend: vitest"
(cd backend && npx vitest run)

section "web: typecheck + vitest (jsdom; fake wallet/chain/API)"
(cd web && npx tsc --noEmit -p . && npx vitest run --reporter=default --reporter=json --outputFile.json=../evidence/test/web-vitest.json)

section "dsa: fixture through the real JSON-lines adapter (stdin -> stdout)"
node -e 'for (const c of require("./docs/fixtures/scheduler.json")) console.log(JSON.stringify(c.input))' \
  | node backend/dist/bin/dsa.js 2>/dev/null > /tmp/dsa-actual.jsonl
node -e '
  const fs = require("fs");
  const expected = require("./docs/fixtures/scheduler.json").map((c) => JSON.stringify(c.expected));
  const actual = fs.readFileSync("/tmp/dsa-actual.jsonl", "utf8").trimEnd().split("\n");
  let ok = actual.length === expected.length;
  expected.forEach((e, i) => { if (JSON.stringify(JSON.parse(actual[i] ?? "null")) !== e) { ok = false; console.log("line", i + 1, "expected", e, "got", actual[i]); } });
  const summary = `dsa fixture: ${expected.length} ops, ${ok ? "all outputs match" : "MISMATCH"}`;
  console.log(summary);
  fs.writeFileSync("evidence/test/dsa-fixture.txt", summary + "\n");
  process.exit(ok ? 0 : 1);
'

section "dsa: deliberate mutation (stale index in swap must fail the tests)"
bash scripts/dsa-mutation.sh backend evidence/test/dsa-mutation.txt

echo
echo "ALL TESTS PASSED"
