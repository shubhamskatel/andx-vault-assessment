#!/usr/bin/env bash
# Deploys AndxVault to the local chain if deployments.json is missing or points at an address
# with no code (e.g. after `make reset`), then adds deterministic demo data. Idempotent.
# Uses anvil's well-known dev key #0 as deployer: TEST-ONLY, never use on a real network.
set -euo pipefail
cd /repo/contracts

DEPLOYER_PK=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 # anvil dev key #0 (public, test-only)
DEP=deployments/deployments.json
chain_id=$(cast chain-id --rpc-url "$RPC_URL")
echo "chain reachable: chainId=$chain_id head=$(cast block-number --rpc-url "$RPC_URL")"
[ "$chain_id" = "31337" ] || { echo "refusing to seed: chainId $chain_id is not the local test chain"; exit 1; }

addr=""
if [ -f "$DEP" ]; then
  addr=$(node -p "require('./$DEP').address")
  if [ "$(cast code "$addr" --rpc-url "$RPC_URL")" = "0x" ]; then
    echo "deployments.json points at $addr but it has no code on this chain; redeploying"
    addr=""
  else
    echo "vault already deployed at $addr"
  fi
fi

if [ -z "$addr" ]; then
  out=$(forge create src/AndxVault.sol:AndxVault --rpc-url "$RPC_URL" --private-key "$DEPLOYER_PK" --broadcast --json)
  addr=$(node -e "console.log(JSON.parse(process.argv[1]).deployedTo)" "$out")
  tx=$(node -e "console.log(JSON.parse(process.argv[1]).transactionHash)" "$out")
  receipt=$(cast receipt "$tx" --rpc-url "$RPC_URL" --json)
  mkdir -p deployments
  node -e '
    const [addr, tx, chainId, receiptJson, out] = process.argv.slice(1);
    const r = JSON.parse(receiptJson);
    if (r.status !== "0x1" && r.status !== "1" && r.status !== 1) throw new Error("deploy failed");
    const doc = {
      chainId: Number(chainId),
      address: addr,
      deploymentTx: tx,
      deploymentBlock: BigInt(r.blockNumber).toString(),
      deploymentBlockHash: r.blockHash,
      note: "local test chain only",
    };
    require("fs").writeFileSync(out, JSON.stringify(doc, null, 2) + "\n");
  ' "$addr" "$tx" "$chain_id" "$receipt" "$DEP"
  echo "deployed AndxVault at $addr"
fi
cat "$DEP"

if ! seed_out=$(VAULT="$addr" forge script script/Seed.s.sol:Seed --rpc-url "$RPC_URL" --broadcast --slow 2>&1); then
  echo "$seed_out"; echo "seed script FAILED"; exit 1
fi
echo "$seed_out" | grep -E "seed:" || true
echo "vault totalLiability=$(cast call "$addr" 'totalLiability()(uint256)' --rpc-url "$RPC_URL")"
