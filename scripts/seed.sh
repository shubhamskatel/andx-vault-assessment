#!/usr/bin/env bash
# Deploys AndxVault to the local chain if deployments.json is missing or points at a
# contract that no longer exists (e.g. after `make reset`), then adds demo data.
# Idempotent. Uses anvil's well-known dev keys: TEST-ONLY, never use on a real network.
set -euo pipefail
cd /repo

cast chain-id --rpc-url "$RPC_URL" >/dev/null
echo "chain reachable: chainId=$(cast chain-id --rpc-url "$RPC_URL") head=$(cast block-number --rpc-url "$RPC_URL")"

if [ ! -f contracts/script/Deploy.s.sol ]; then
  echo "seed: contract deploy is added in Phase 1; nothing to deploy yet"
  exit 0
fi
