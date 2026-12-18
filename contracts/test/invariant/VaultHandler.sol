// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IAndxVault} from "../../src/IAndxVault.sol";
import {AndxVault} from "../../src/AndxVault.sol";
import {VaultTestBase} from "../utils/VaultTestBase.sol";
import {CallbackReceiver, ForceSender} from "../utils/Mocks.sol";

/// Drives the vault with 3 owners through deposits, valid and invalid withdrawals, replays,
/// time advances, forced ETH and a re-entering callback receiver, while keeping an exact
/// ghost model. Every handler function swallows reverts so call counts stay meaningful, and
/// counts successes separately so an all-revert run cannot look strong.
contract VaultHandler is VaultTestBase {
    AndxVault public immutable vault;
    CallbackReceiver public immutable callbackReceiver;

    uint256[3] internal pks = [uint256(0xA11CE), 0xB0B, 0xCA401];
    address[3] public owners;
    address[3] internal eoaRecipients;

    // ---- ghost model
    mapping(address => uint256) public ghostBalance;
    mapping(address => uint256) public ghostNonce;
    uint256 public ghostLiability;
    uint256 public ghostForced;
    /// successes per (owner, nonce): must never exceed 1
    mapping(address => mapping(uint256 => uint256)) public successesFor;
    uint256 public maxSuccessesForAnyNonce;

    // ---- last successful withdrawal, kept for replay attempts
    IAndxVault.Withdraw internal lastAuth;
    bytes internal lastSig;
    bool internal haveLast;

    // ---- counters (reported in afterInvariant)
    uint256 public depositCalls;
    uint256 public depositOk;
    uint256 public validCalls;
    uint256 public validOk;
    uint256 public validToCallbackOk;
    uint256 public invalidCalls;
    uint256 public invalidUnexpectedOk; // must stay 0
    uint256 public replayCalls;
    uint256 public replayUnexpectedOk; // must stay 0
    uint256 public warpCalls;
    uint256 public forceCalls;

    constructor(AndxVault v) {
        vault = v;
        callbackReceiver = new CallbackReceiver(v);
        for (uint256 i; i < 3; i++) {
            owners[i] = vm.addr(pks[i]);
            eoaRecipients[i] = address(uint160(0xBEEF0000 + i));
        }
    }

    function _owner(uint256 seed) internal view returns (uint256 i, address o) {
        i = seed % 3;
        o = owners[i];
    }

    function _record(IAndxVault.Withdraw memory a) internal {
        ghostBalance[a.owner] -= a.amount;
        ghostLiability -= a.amount;
        ghostNonce[a.owner] += 1;
        uint256 n = ++successesFor[a.owner][a.nonce];
        if (n > maxSuccessesForAnyNonce) maxSuccessesForAnyNonce = n;
    }

    // ------------------------------------------------------------ actions

    function deposit(uint256 ownerSeed, uint256 amount) external {
        depositCalls++;
        (, address o) = _owner(ownerSeed);
        amount = bound(amount, 1, 1_000_000 ether);
        vm.deal(o, o.balance + amount);
        vm.prank(o);
        try vault.deposit{value: amount}() {
            depositOk++;
            ghostBalance[o] += amount;
            ghostLiability += amount;
        } catch {}
    }

    /// A correctly signed, in-budget withdrawal. Must ALWAYS succeed.
    function withdrawValid(uint256 ownerSeed, uint256 amountSeed, uint256 recipientSeed, uint256 submitterSeed, bool armCallback)
        external
    {
        (uint256 i, address o) = _owner(ownerSeed);
        uint256 bal = vault.balances(o);
        if (bal == 0) return; // nothing valid to do; not counted as a call
        validCalls++;
        bool toCallback = recipientSeed % 4 == 0;
        address recipient = toCallback ? address(callbackReceiver) : eoaRecipients[recipientSeed % 3];
        IAndxVault.Withdraw memory a = IAndxVault.Withdraw({
            owner: o,
            recipient: recipient,
            amount: bound(amountSeed, 1, bal),
            nonce: vault.nonces(o),
            deadline: block.timestamp + bound(amountSeed, 0, 2 days)
        });
        bytes memory sig = sign(vault, pks[i], a);

        if (toCallback && armCallback) {
            // The receiver will try to re-enter with a valid signature for the NEXT nonce.
            IAndxVault.Withdraw memory next = IAndxVault.Withdraw(o, recipient, 1, a.nonce + 1, block.timestamp + 1 days);
            callbackReceiver.arm(next, sign(vault, pks[i], next));
        }

        vm.prank(eoaRecipients[submitterSeed % 3]); // any account can submit
        try vault.withdraw(a, sig) {
            validOk++;
            if (toCallback) validToCallbackOk++;
            _record(a);
            lastAuth = a;
            lastSig = sig;
            haveLast = true;
        } catch {}
    }

    /// Each variant must revert. kind selects the defect.
    function withdrawInvalid(uint256 ownerSeed, uint256 kind, uint256 amountSeed) external {
        invalidCalls++;
        (uint256 i, address o) = _owner(ownerSeed);
        uint256 bal = vault.balances(o);
        IAndxVault.Withdraw memory a = IAndxVault.Withdraw({
            owner: o,
            recipient: eoaRecipients[0],
            amount: bound(amountSeed, 1, bal == 0 ? 1 : bal),
            nonce: vault.nonces(o),
            deadline: block.timestamp + 1 hours
        });
        bytes memory sig;
        kind = kind % 8;
        if (kind == 0) {
            sig = sign(vault, pks[(i + 1) % 3], a); // wrong signer
        } else if (kind == 1) {
            sig = sign(vault, pks[i], a);
            a.amount += 1; // tampered amount
        } else if (kind == 2) {
            sig = sign(vault, pks[i], a);
            a.recipient = eoaRecipients[1]; // tampered recipient
        } else if (kind == 3) {
            a.deadline = block.timestamp - 1; // expired
            sig = sign(vault, pks[i], a);
        } else if (kind == 4) {
            a.nonce += 1 + (amountSeed % 3); // future nonce
            sig = sign(vault, pks[i], a);
        } else if (kind == 5) {
            sig = toHighS(sign(vault, pks[i], a)); // malleated
        } else if (kind == 6) {
            a.amount = bal + 1 + (amountSeed % 1 ether); // overdraft
            sig = sign(vault, pks[i], a);
        } else {
            sig = signDigest(pks[i], manualDigest("AndX Vault", "1", 1, address(vault), a)); // wrong chain
        }
        try vault.withdraw(a, sig) {
            invalidUnexpectedOk++;
            _record(a); // keep the model honest so the invariant reports the real damage
        } catch {}
    }

    function replayLast(uint256 submitterSeed) external {
        if (!haveLast) return;
        replayCalls++;
        vm.prank(eoaRecipients[submitterSeed % 3]);
        try vault.withdraw(lastAuth, lastSig) {
            replayUnexpectedOk++;
            _record(lastAuth);
        } catch {}
    }

    function warp(uint256 secs) external {
        warpCalls++;
        vm.warp(block.timestamp + bound(secs, 1, 3 days));
    }

    function forceEth(uint256 amount) external {
        forceCalls++;
        amount = bound(amount, 1, 10 ether);
        vm.deal(address(this), address(this).balance + amount);
        new ForceSender{value: amount}(payable(address(vault)));
        ghostForced += amount;
    }

    function ownerAt(uint256 i) external view returns (address) {
        return owners[i];
    }
}
