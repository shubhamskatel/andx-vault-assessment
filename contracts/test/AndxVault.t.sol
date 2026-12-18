// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IAndxVault} from "../src/IAndxVault.sol";
import {AndxVault} from "../src/AndxVault.sol";
import {VaultTestBase} from "./utils/VaultTestBase.sol";
import {RevertingRecipient, ReentrantRecipient, ForceSender} from "./utils/Mocks.sol";

/// Unit tests. Each required case from SPECIFICATION section 06 has a named test:
/// wrong signer/domain/chain/contract; changed recipient/amount/deadline; malformed/high-s;
/// replay; deadline boundary; zero and overdraft; callback recipient; reverting recipient;
/// concurrent nonce reuse; two owners isolated; integer precision above 2^53.
contract AndxVaultTest is VaultTestBase {
    AndxVault vault;

    uint256 alicePk = 0xA11CE;
    uint256 bobPk = 0xB0B;
    address alice;
    address bob;
    address carol = makeAddr("carol"); // recipient
    address relayer = makeAddr("relayer"); // any submitter

    function setUp() public {
        vault = new AndxVault();
        alice = vm.addr(alicePk);
        bob = vm.addr(bobPk);
        vm.deal(alice, 1_000 ether);
        vm.deal(bob, 1_000 ether);
        vm.warp(1_700_000_000);
    }

    // ---------------------------------------------------------------- helpers

    function _deposit(address who, uint256 amount) internal {
        vm.prank(who);
        vault.deposit{value: amount}();
    }

    function _auth(address owner, address recipient, uint256 amount) internal view returns (IAndxVault.Withdraw memory) {
        return IAndxVault.Withdraw({
            owner: owner,
            recipient: recipient,
            amount: amount,
            nonce: vault.nonces(owner),
            deadline: block.timestamp + 1 hours
        });
    }

    function _expectUnchanged(address owner, uint256 bal, uint256 nonce, uint256 liability) internal view {
        assertEq(vault.balances(owner), bal, "balance changed");
        assertEq(vault.nonces(owner), nonce, "nonce changed");
        assertEq(vault.totalLiability(), liability, "liability changed");
    }

    // ---------------------------------------------------------------- deposit

    function test_deposit_creditsExactlyAndEmits() public {
        vm.expectEmit(true, false, false, true, address(vault));
        emit IAndxVault.Deposited(alice, 3 ether);
        _deposit(alice, 3 ether);
        assertEq(vault.balances(alice), 3 ether);
        assertEq(vault.totalLiability(), 3 ether);
        assertEq(vault.nonces(alice), 0, "nonces start at zero");
        assertEq(address(vault).balance, 3 ether);
    }

    function test_deposit_zeroReverts() public {
        vm.prank(alice);
        vm.expectRevert(AndxVault.ZeroDeposit.selector);
        vault.deposit{value: 0}();
    }

    function test_plainEthTransferReverts() public {
        vm.prank(alice);
        (bool ok,) = address(vault).call{value: 1 ether}("");
        assertFalse(ok, "plain transfer must revert");
        assertEq(vault.totalLiability(), 0);
    }

    function test_forcedEth_backingExceedsLiability() public {
        _deposit(alice, 1 ether);
        new ForceSender{value: 5 ether}(payable(address(vault)));
        assertEq(address(vault).balance, 6 ether);
        assertEq(vault.totalLiability(), 1 ether, "forced ETH is not anyone's credit");
        assertGe(address(vault).balance, vault.totalLiability());
    }

    // ---------------------------------------------------------------- happy path

    function test_withdraw_anySubmitter_paysRecipient_incrementsNonce() public {
        _deposit(alice, 5 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 2 ether);
        bytes memory sig = sign(vault, alicePk, a);

        vm.expectEmit(true, true, false, true, address(vault));
        emit IAndxVault.Withdrawn(alice, carol, 2 ether, 0);
        vm.prank(relayer);
        vault.withdraw(a, sig);

        assertEq(carol.balance, 2 ether, "recipient paid exactly amount");
        assertEq(relayer.balance, 0, "no relayer fee");
        assertEq(vault.balances(alice), 3 ether);
        assertEq(vault.totalLiability(), 3 ether);
        assertEq(vault.nonces(alice), 1);
        assertEq(address(vault).balance, 3 ether);
    }

    function test_digest_matchesIndependentEip712() public view {
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1);
        assertEq(vault.digest(a), canonicalDigest(vault, a));
        assertEq(block.chainid, 31337);
    }

    // ---------------------------------------------------------------- wrong signer / domain / chain / contract

    function test_reject_wrongSigner() public {
        _deposit(alice, 1 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether);
        bytes memory sig = sign(vault, bobPk, a); // bob signs for alice
        vm.expectRevert(AndxVault.InvalidSignature.selector);
        vault.withdraw(a, sig);
        _expectUnchanged(alice, 1 ether, 0, 1 ether);
    }

    function test_reject_wrongDomainName() public {
        _deposit(alice, 1 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether);
        bytes memory sig = signDigest(alicePk, manualDigest("AndX Vault ", "1", block.chainid, address(vault), a));
        vm.expectRevert(AndxVault.InvalidSignature.selector);
        vault.withdraw(a, sig);
    }

    function test_reject_wrongDomainVersion() public {
        _deposit(alice, 1 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether);
        bytes memory sig = signDigest(alicePk, manualDigest("AndX Vault", "2", block.chainid, address(vault), a));
        vm.expectRevert(AndxVault.InvalidSignature.selector);
        vault.withdraw(a, sig);
    }

    function test_reject_wrongChain() public {
        _deposit(alice, 1 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether);
        bytes memory sig = signDigest(alicePk, manualDigest("AndX Vault", "1", 1, address(vault), a));
        vm.expectRevert(AndxVault.InvalidSignature.selector);
        vault.withdraw(a, sig);
    }

    function test_reject_signatureFromOtherChainAfterFork() public {
        _deposit(alice, 1 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether);
        bytes memory sig = sign(vault, alicePk, a); // signed for 31337
        vm.chainId(1); // chain id changes (e.g. fork): domain separator must follow it
        vm.expectRevert(AndxVault.InvalidSignature.selector);
        vault.withdraw(a, sig);
    }

    function test_reject_wrongContract() public {
        AndxVault other = new AndxVault();
        _deposit(alice, 1 ether);
        vm.prank(alice);
        other.deposit{value: 1 ether}();
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether);
        bytes memory sigForOther = sign(other, alicePk, a);
        vm.expectRevert(AndxVault.InvalidSignature.selector);
        vault.withdraw(a, sigForOther);
        other.withdraw(a, sigForOther); // valid where it was meant to be used
        assertEq(vault.balances(alice), 1 ether);
    }

    // ---------------------------------------------------------------- tampered fields

    function test_reject_changedRecipient() public {
        _deposit(alice, 1 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether);
        bytes memory sig = sign(vault, alicePk, a);
        a.recipient = relayer;
        vm.expectRevert(AndxVault.InvalidSignature.selector);
        vault.withdraw(a, sig);
    }

    function test_reject_changedAmount() public {
        _deposit(alice, 2 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether);
        bytes memory sig = sign(vault, alicePk, a);
        a.amount = 2 ether;
        vm.expectRevert(AndxVault.InvalidSignature.selector);
        vault.withdraw(a, sig);
    }

    function test_reject_changedDeadline() public {
        _deposit(alice, 1 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether);
        bytes memory sig = sign(vault, alicePk, a);
        a.deadline += 1;
        vm.expectRevert(AndxVault.InvalidSignature.selector);
        vault.withdraw(a, sig);
    }

    function test_reject_changedOwner() public {
        _deposit(alice, 1 ether);
        _deposit(bob, 1 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether);
        bytes memory sig = sign(vault, alicePk, a);
        a.owner = bob;
        vm.expectRevert(AndxVault.InvalidSignature.selector);
        vault.withdraw(a, sig);
    }

    // ---------------------------------------------------------------- malformed signatures

    function test_reject_highS() public {
        _deposit(alice, 1 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether);
        bytes memory sig = sign(vault, alicePk, a);
        bytes memory malleated = toHighS(sig);
        // Sanity: the malleated form still recovers to alice with raw ecrecover.
        (bytes32 r, bytes32 s, uint8 v) = _split(malleated);
        assertEq(ecrecover(vault.digest(a), v, r, s), alice);
        vm.expectRevert(AndxVault.InvalidSignature.selector);
        vault.withdraw(a, malleated);
        vault.withdraw(a, sig); // the canonical form still works
    }

    function test_reject_wrongLengths() public {
        _deposit(alice, 1 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether);
        bytes memory sig = sign(vault, alicePk, a);
        (bytes32 r, bytes32 s, uint8 v) = _split(sig);
        bytes[4] memory bad = [
            bytes(""),
            abi.encodePacked(r, s), // 64 bytes (EIP-2098 compact form is not accepted)
            abi.encodePacked(r, s, v, uint8(0)), // 66 bytes
            abi.encodePacked(r) // 32 bytes
        ];
        for (uint256 i; i < bad.length; i++) {
            vm.expectRevert(AndxVault.InvalidSignature.selector);
            vault.withdraw(a, bad[i]);
        }
    }

    function test_reject_badV_and_zeroRecovery() public {
        _deposit(alice, 1 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether);
        (bytes32 r, bytes32 s,) = _split(sign(vault, alicePk, a));
        vm.expectRevert(AndxVault.InvalidSignature.selector);
        vault.withdraw(a, abi.encodePacked(r, s, uint8(0)));
        vm.expectRevert(AndxVault.InvalidSignature.selector);
        vault.withdraw(a, abi.encodePacked(r, s, uint8(29)));
        // r = 0, s = 1: ecrecover returns address(0)
        vm.expectRevert(AndxVault.InvalidSignature.selector);
        vault.withdraw(a, abi.encodePacked(bytes32(0), bytes32(uint256(1)), uint8(27)));
        vm.expectRevert(AndxVault.InvalidSignature.selector);
        vault.withdraw(a, new bytes(65));
    }

    // ---------------------------------------------------------------- replay / nonces

    function test_reject_replay() public {
        _deposit(alice, 5 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether);
        bytes memory sig = sign(vault, alicePk, a);
        vault.withdraw(a, sig);
        vm.expectRevert(abi.encodeWithSelector(AndxVault.InvalidNonce.selector, 1, 0));
        vault.withdraw(a, sig);
        // Still rejected after more deposits.
        _deposit(alice, 5 ether);
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(AndxVault.InvalidNonce.selector, 1, 0));
        vault.withdraw(a, sig);
        assertEq(carol.balance, 1 ether, "paid once");
        assertEq(vault.nonces(alice), 1);
    }

    function test_reject_futureNonce() public {
        _deposit(alice, 5 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether);
        a.nonce = 1;
        bytes memory sig = sign(vault, alicePk, a);
        vm.expectRevert(abi.encodeWithSelector(AndxVault.InvalidNonce.selector, 0, 1));
        vault.withdraw(a, sig);
    }

    /// Two different authorisations signed for the same nonce: only the first to land succeeds.
    function test_concurrentNonceReuse_onlyOneSucceeds() public {
        _deposit(alice, 5 ether);
        IAndxVault.Withdraw memory a1 = _auth(alice, carol, 1 ether);
        IAndxVault.Withdraw memory a2 = _auth(alice, relayer, 2 ether);
        bytes memory s1 = sign(vault, alicePk, a1);
        bytes memory s2 = sign(vault, alicePk, a2);
        vault.withdraw(a2, s2);
        vm.expectRevert(abi.encodeWithSelector(AndxVault.InvalidNonce.selector, 1, 0));
        vault.withdraw(a1, s1);
        assertEq(vault.balances(alice), 3 ether);
        assertEq(carol.balance, 0);
        assertEq(relayer.balance, 2 ether);
    }

    // ---------------------------------------------------------------- deadline boundary

    function test_deadline_equalToTimestamp_succeeds() public {
        _deposit(alice, 1 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether);
        a.deadline = block.timestamp;
        vault.withdraw(a, sign(vault, alicePk, a));
        assertEq(carol.balance, 1 ether);
    }

    function test_deadline_oneSecondExpired_reverts() public {
        _deposit(alice, 1 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether);
        a.deadline = block.timestamp;
        bytes memory sig = sign(vault, alicePk, a);
        vm.warp(block.timestamp + 1);
        vm.expectRevert(abi.encodeWithSelector(AndxVault.Expired.selector, a.deadline, a.deadline + 1));
        vault.withdraw(a, sig);
        _expectUnchanged(alice, 1 ether, 0, 1 ether);
    }

    // ---------------------------------------------------------------- zero / overdraft / zero address

    function test_reject_zeroAmount() public {
        _deposit(alice, 1 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 0);
        bytes memory sig = sign(vault, alicePk, a);
        vm.expectRevert(AndxVault.ZeroAmount.selector);
        vault.withdraw(a, sig);
    }

    function test_reject_overdraft() public {
        _deposit(alice, 1 ether);
        IAndxVault.Withdraw memory a = _auth(alice, carol, 1 ether + 1);
        bytes memory sig = sign(vault, alicePk, a);
        vm.expectRevert(abi.encodeWithSelector(AndxVault.InsufficientBalance.selector, 1 ether, 1 ether + 1));
        vault.withdraw(a, sig);
        _expectUnchanged(alice, 1 ether, 0, 1 ether);
    }

    function test_reject_overdraft_evenWhenVaultHoldsOthersFunds() public {
        _deposit(alice, 1 ether);
        _deposit(bob, 100 ether); // vault has plenty of ETH, but not alice's
        IAndxVault.Withdraw memory a = _auth(alice, carol, 2 ether);
        bytes memory sig = sign(vault, alicePk, a);
        vm.expectRevert(abi.encodeWithSelector(AndxVault.InsufficientBalance.selector, 1 ether, 2 ether));
        vault.withdraw(a, sig);
    }

    function test_reject_zeroOwnerOrRecipient() public {
        _deposit(alice, 1 ether);
        IAndxVault.Withdraw memory a = _auth(alice, address(0), 1 ether);
        bytes memory sig = sign(vault, alicePk, a);
        vm.expectRevert(AndxVault.ZeroAddress.selector);
        vault.withdraw(a, sig);
        IAndxVault.Withdraw memory b = _auth(address(0), carol, 1 ether);
        vm.expectRevert(AndxVault.ZeroAddress.selector);
        vault.withdraw(b, sig);
    }

    // ---------------------------------------------------------------- recipients with code

    function test_revertingRecipient_revertsEverything() public {
        RevertingRecipient rr = new RevertingRecipient();
        _deposit(alice, 1 ether);
        IAndxVault.Withdraw memory a = _auth(alice, address(rr), 1 ether);
        bytes memory sig = sign(vault, alicePk, a);
        vm.expectRevert(AndxVault.TransferFailed.selector);
        vault.withdraw(a, sig);
        _expectUnchanged(alice, 1 ether, 0, 1 ether);
        assertEq(address(vault).balance, 1 ether);
    }

    /// The recipient re-enters withdraw with a VALID signature for nonce 1 and tries deposit.
    /// Both re-entries are blocked; the outer withdrawal completes; accounting is exact; and the
    /// state the recipient read during its callback was already final (checks-effects-interactions),
    /// so the guard is not hiding stale accounting.
    function test_callbackRecipient_reentryBlocked_accountingExact() public {
        ReentrantRecipient rr = new ReentrantRecipient(vault);
        vm.deal(address(rr), 1 ether);
        _deposit(alice, 5 ether);

        IAndxVault.Withdraw memory outer = _auth(alice, address(rr), 1 ether);
        bytes memory outerSig = sign(vault, alicePk, outer);
        IAndxVault.Withdraw memory inner = IAndxVault.Withdraw(alice, address(rr), 1 ether, 1, block.timestamp + 1 hours);
        rr.arm(inner, sign(vault, alicePk, inner), false);

        vault.withdraw(outer, outerSig);

        assertEq(rr.callbacks(), 1);
        assertFalse(rr.reentryWithdrawSucceeded(), "re-entrant withdraw must fail");
        assertFalse(rr.reentryDepositSucceeded(), "re-entrant deposit must fail");
        assertEq(rr.seenBalance(), 4 ether, "callback saw post-debit balance");
        assertEq(rr.seenNonce(), 1, "callback saw incremented nonce");
        assertEq(rr.seenLiability(), 4 ether);
        assertEq(vault.balances(alice), 4 ether);
        assertEq(vault.nonces(alice), 1);
        assertEq(vault.totalLiability(), 4 ether);
        assertEq(address(rr).balance, 2 ether);
        // The inner signature (nonce 1) is still usable normally afterwards, exactly once.
        vault.withdraw(inner, sign(vault, alicePk, inner));
        assertEq(vault.balances(alice), 3 ether);
    }

    function test_callbackRecipient_bubblingRevert_revertsEverything() public {
        ReentrantRecipient rr = new ReentrantRecipient(vault);
        _deposit(alice, 5 ether);
        IAndxVault.Withdraw memory outer = _auth(alice, address(rr), 1 ether);
        IAndxVault.Withdraw memory inner = IAndxVault.Withdraw(alice, address(rr), 1 ether, 1, block.timestamp + 1 hours);
        rr.arm(inner, sign(vault, alicePk, inner), true);
        bytes memory sig = sign(vault, alicePk, outer);
        vm.expectRevert(AndxVault.TransferFailed.selector);
        vault.withdraw(outer, sig);
        _expectUnchanged(alice, 5 ether, 0, 5 ether);
    }

    // ---------------------------------------------------------------- isolation

    function test_twoOwnersIsolated() public {
        _deposit(alice, 3 ether);
        _deposit(bob, 7 ether);
        // alice cannot spend bob's credit, whether she names bob as owner or not
        IAndxVault.Withdraw memory a = _auth(bob, alice, 1 ether);
        bytes memory sig = sign(vault, alicePk, a);
        vm.expectRevert(AndxVault.InvalidSignature.selector);
        vault.withdraw(a, sig);
        // alice spending her own does not touch bob
        IAndxVault.Withdraw memory own = _auth(alice, carol, 3 ether);
        vault.withdraw(own, sign(vault, alicePk, own));
        assertEq(vault.balances(alice), 0);
        assertEq(vault.balances(bob), 7 ether);
        assertEq(vault.nonces(bob), 0);
        assertEq(vault.totalLiability(), 7 ether);
    }

    // ---------------------------------------------------------------- precision

    function test_precisionAbove2pow53() public {
        uint256 big = (uint256(1) << 53) + 1; // 9007199254740993: not representable as a JS Number
        uint256 huge = 123_456_789_012_345_678_901_234_567; // > 2^86
        vm.deal(alice, huge * 2);
        _deposit(alice, big);
        _deposit(alice, huge);
        assertEq(vault.balances(alice), big + huge);
        IAndxVault.Withdraw memory a = _auth(alice, carol, big);
        vault.withdraw(a, sign(vault, alicePk, a));
        assertEq(carol.balance, big);
        assertEq(vault.balances(alice), huge);
        assertEq(vault.totalLiability(), huge);
    }

    // ---------------------------------------------------------------- fuzz

    function testFuzz_depositWithdraw_exact(uint96 dep, uint96 wd, address to) public {
        vm.assume(to != address(0) && to.code.length == 0 && uint160(to) > 0xFFFF && to != address(vault));
        vm.assume(to != alice);
        assumeNotForgeAddress(to);
        dep = uint96(bound(dep, 1, 1_000 ether));
        _deposit(alice, dep);
        IAndxVault.Withdraw memory a = _auth(alice, to, wd);
        bytes memory sig = sign(vault, alicePk, a);
        uint256 before = to.balance;
        if (wd == 0) {
            vm.expectRevert(AndxVault.ZeroAmount.selector);
            vault.withdraw(a, sig);
        } else if (wd > dep) {
            vm.expectRevert(abi.encodeWithSelector(AndxVault.InsufficientBalance.selector, uint256(dep), uint256(wd)));
            vault.withdraw(a, sig);
        } else {
            vault.withdraw(a, sig);
            assertEq(to.balance - before, wd);
            assertEq(vault.balances(alice), uint256(dep) - wd);
        }
        assertEq(vault.totalLiability(), vault.balances(alice));
        assertGe(address(vault).balance, vault.totalLiability());
    }

    function _split(bytes memory sig) internal pure returns (bytes32 r, bytes32 s, uint8 v) {
        assembly {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
    }
}
