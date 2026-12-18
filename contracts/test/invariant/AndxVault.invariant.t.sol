// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test, console2} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {AndxVault} from "../../src/AndxVault.sol";
import {VaultHandler} from "./VaultHandler.sol";

/// Stateful invariants (foundry.toml: 128 runs x 64 depth, fail_on_revert = false).
contract AndxVaultInvariantTest is StdInvariant, Test {
    AndxVault vault;
    VaultHandler handler;

    function setUp() public {
        vm.warp(1_700_000_000);
        vault = new AndxVault();
        handler = new VaultHandler(vault);
        targetContract(address(handler));
        bytes4[] memory selectors = new bytes4[](6);
        selectors[0] = VaultHandler.deposit.selector;
        selectors[1] = VaultHandler.withdrawValid.selector;
        selectors[2] = VaultHandler.withdrawInvalid.selector;
        selectors[3] = VaultHandler.replayLast.selector;
        selectors[4] = VaultHandler.warp.selector;
        selectors[5] = VaultHandler.forceEth.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    /// Exact model: every owner's balance and nonce match the ghost model.
    function invariant_exactBalancesAndNonces() public view {
        for (uint256 i; i < 3; i++) {
            address o = handler.ownerAt(i);
            assertEq(vault.balances(o), handler.ghostBalance(o), "balance != model");
            assertEq(vault.nonces(o), handler.ghostNonce(o), "nonce != model");
        }
    }

    /// totalLiability equals the model and the sum of tracked balances.
    function invariant_liabilityIsSumOfBalances() public view {
        uint256 sum;
        for (uint256 i; i < 3; i++) sum += vault.balances(handler.ownerAt(i));
        assertEq(vault.totalLiability(), sum, "liability != sum(balances)");
        assertEq(vault.totalLiability(), handler.ghostLiability(), "liability != model");
    }

    /// Backing covers liability; forced ETH can only make it larger.
    function invariant_backingCoversLiability() public view {
        assertGe(address(vault).balance, vault.totalLiability(), "under-backed");
        assertEq(address(vault).balance, vault.totalLiability() + handler.ghostForced(), "unexplained ETH movement");
    }

    /// At most one success per (owner, nonce); no invalid, replayed or re-entrant withdrawal ever succeeds;
    /// every valid withdrawal succeeds.
    function invariant_atMostOncePerNonce_noUnauthorisedSuccess() public view {
        assertLe(handler.maxSuccessesForAnyNonce(), 1, "nonce used twice");
        assertEq(handler.invalidUnexpectedOk(), 0, "invalid withdrawal succeeded");
        assertEq(handler.replayUnexpectedOk(), 0, "replay succeeded");
        assertEq(handler.callbackReceiver().reentrySuccesses(), 0, "re-entrant withdrawal succeeded");
        assertEq(handler.validOk(), handler.validCalls(), "a valid withdrawal failed");
    }

    /// Success counters per run, so an all-revert suite cannot look strong.
    /// (forge also prints per-selector call/revert metrics because show_metrics = true.)
    function afterInvariant() public {
        string memory line = string.concat(
                "COUNTS deposits_ok=",
                vm.toString(handler.depositOk()),
                " valid_ok=",
                vm.toString(handler.validOk()),
                "/",
                vm.toString(handler.validCalls()),
                " valid_to_callback_ok=",
                vm.toString(handler.validToCallbackOk()),
                " invalid_rejected=",
                vm.toString(handler.invalidCalls() - handler.invalidUnexpectedOk()),
                " replays_rejected=",
                vm.toString(handler.replayCalls() - handler.replayUnexpectedOk()),
                " reentry_attempts=",
                vm.toString(handler.callbackReceiver().reentryAttempts()),
                " warps=",
                vm.toString(handler.warpCalls()),
                " forced=",
                vm.toString(handler.forceCalls())
        );
        console2.log(line);
        // One line per run; scripts/test-all.sh sums them into evidence/test/invariant-counts.txt.
        vm.writeLine("test-results/invariant-counts.log", line);
    }
}
