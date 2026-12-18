#!/usr/bin/env bash
# Runs every automated suite inside the tools container. Exits nonzero on the first failure.
# Machine-readable outputs go to evidence/test/ (mounted from the host).
set -euo pipefail
cd /repo
mkdir -p evidence/test

section() { printf '\n===== %s =====\n' "$1"; }

section "contracts: forge build"
(cd contracts && forge build --sizes) | tee evidence/test/forge-build.txt
if compgen -G "contracts/test/*.t.sol" >/dev/null; then
  section "contracts: forge test (unit + fuzz + invariants)"
  (cd contracts && forge test -vv --json) > evidence/test/forge-test.json
  (cd contracts && forge test -vv) | tee evidence/test/forge-test.txt
fi

section "backend: typecheck"
(cd backend && npx tsc --noEmit -p tsconfig.json)

section "backend: vitest"
(cd backend && npx vitest run)

echo
echo "ALL TESTS PASSED"
