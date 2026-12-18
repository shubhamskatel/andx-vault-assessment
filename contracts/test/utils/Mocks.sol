// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IAndxVault} from "../../src/IAndxVault.sol";
import {AndxVault} from "../../src/AndxVault.sol";

/// Recipient whose receive() always reverts.
contract RevertingRecipient {
    receive() external payable {
        revert("no thanks");
    }
}

/// Recipient that, during its callback, (1) records what the vault reports for the owner,
/// (2) tries to re-enter withdraw with a valid signature for the owner's NEXT nonce and
/// (3) tries to re-enter deposit. Re-entry attempts are caught and recorded so the outer
/// withdrawal can still complete and the test can inspect what happened.
contract ReentrantRecipient {
    AndxVault public immutable vault;
    IAndxVault.Withdraw public nextAuth;
    bytes public nextSig;
    bool public armed;
    bool public revertOnReentryFailure;

    uint256 public seenBalance;
    uint256 public seenNonce;
    uint256 public seenLiability;
    bool public reentryWithdrawSucceeded;
    bool public reentryDepositSucceeded;
    uint256 public callbacks;

    constructor(AndxVault v) {
        vault = v;
    }

    function arm(IAndxVault.Withdraw calldata auth, bytes calldata sig, bool bubble) external {
        nextAuth = auth;
        nextSig = sig;
        armed = true;
        revertOnReentryFailure = bubble;
    }

    receive() external payable {
        callbacks++;
        IAndxVault.Withdraw memory a = nextAuth;
        seenBalance = vault.balances(a.owner);
        seenNonce = vault.nonces(a.owner);
        seenLiability = vault.totalLiability();
        if (!armed) return;
        armed = false;

        try vault.withdraw(a, nextSig) {
            reentryWithdrawSucceeded = true;
        } catch {
            if (revertOnReentryFailure) revert("reentry blocked");
        }
        try vault.deposit{value: 1}() {
            reentryDepositSucceeded = true;
        } catch {}
    }
}

/// Recipient used by the invariant handler: accepts ETH and, when armed, attempts one re-entrant
/// withdrawal. It never reverts, so valid withdrawals to it must always succeed.
contract CallbackReceiver {
    AndxVault public immutable vault;
    IAndxVault.Withdraw internal pending;
    bytes internal pendingSig;
    bool internal armed;
    uint256 public reentrySuccesses;
    uint256 public reentryAttempts;

    constructor(AndxVault v) {
        vault = v;
    }

    function arm(IAndxVault.Withdraw calldata auth, bytes calldata sig) external {
        pending = auth;
        pendingSig = sig;
        armed = true;
    }

    receive() external payable {
        if (!armed) return;
        armed = false;
        reentryAttempts++;
        try vault.withdraw(pending, pendingSig) {
            reentrySuccesses++;
        } catch {}
    }
}

/// Forces ETH into the vault via selfdestruct (still transfers value under EIP-6780).
contract ForceSender {
    constructor(address payable target) payable {
        selfdestruct(target);
    }
}
