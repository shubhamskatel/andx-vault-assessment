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

echo
echo "ALL TESTS PASSED"
