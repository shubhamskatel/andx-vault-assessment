// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script, console2} from "forge-std/Script.sol";
import {IAndxVault} from "../src/IAndxVault.sol";
import {AndxVault} from "../src/AndxVault.sol";

/// Deterministic demo activity on the LOCAL chain. Idempotent: does nothing if the demo owner
/// already has activity. Keys are derived from anvil's public default mnemonic: TEST-ONLY.
contract Seed is Script {
    string internal constant ANVIL_TEST_MNEMONIC = "test test test test test test test test test test test junk";

    function run() external {
        AndxVault vault = AndxVault(vm.envAddress("VAULT"));
        uint256 alicePk = vm.deriveKey(ANVIL_TEST_MNEMONIC, 1);
        uint256 bobPk = vm.deriveKey(ANVIL_TEST_MNEMONIC, 2);
        uint256 relayerPk = vm.deriveKey(ANVIL_TEST_MNEMONIC, 4);
        address alice = vm.addr(alicePk);
        address bob = vm.addr(bobPk);
        address carol = vm.addr(vm.deriveKey(ANVIL_TEST_MNEMONIC, 3));

        if (vault.nonces(alice) > 0 || vault.balances(alice) > 0) {
            console2.log("seed: demo data already present; nothing to do");
            return;
        }

        vm.broadcast(alicePk);
        vault.deposit{value: 10 ether}();
        vm.broadcast(bobPk);
        vault.deposit{value: 5 ether}();
        // 2^53 + 1 wei: exercises exact integer handling end to end (indexer, API JSON, UI).
        vm.broadcast(bobPk);
        vault.deposit{value: 9007199254740993}();

        // Alice signs; a different account (relayer) submits. Pays carol 1 ETH.
        IAndxVault.Withdraw memory a = IAndxVault.Withdraw({
            owner: alice, recipient: carol, amount: 1 ether, nonce: vault.nonces(alice), deadline: block.timestamp + 1 days
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(alicePk, vault.digest(a));
        vm.broadcast(relayerPk);
        vault.withdraw(a, abi.encodePacked(r, s, v));

        console2.log("seed: alice", alice);
        console2.log("seed: bob", bob);
        console2.log("seed: carol (recipient)", carol);
    }
}
