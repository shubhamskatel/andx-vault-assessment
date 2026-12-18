// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {IAndxVault} from "../../src/IAndxVault.sol";
import {AndxVault} from "../../src/AndxVault.sol";

abstract contract VaultTestBase is Test {
    bytes32 internal constant TYPEHASH =
        keccak256("Withdraw(address owner,address recipient,uint256 amount,uint256 nonce,uint256 deadline)");
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    // secp256k1 group order
    uint256 internal constant N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    /// Independent re-implementation of the domain + struct hashing, so a domain mistake in the
    /// contract cannot be hidden by reusing the contract's own digest() in tests.
    function manualDigest(
        string memory name,
        string memory version,
        uint256 chainId,
        address verifying,
        IAndxVault.Withdraw memory a
    ) internal pure returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256(bytes(name)), keccak256(bytes(version)), chainId, verifying)
        );
        bytes32 structHash = keccak256(abi.encode(TYPEHASH, a.owner, a.recipient, a.amount, a.nonce, a.deadline));
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    function canonicalDigest(AndxVault v, IAndxVault.Withdraw memory a) internal view returns (bytes32) {
        return manualDigest("AndX Vault", "1", block.chainid, address(v), a);
    }

    function signDigest(uint256 pk, bytes32 d) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, d);
        return abi.encodePacked(r, s, v);
    }

    function sign(AndxVault v, uint256 pk, IAndxVault.Withdraw memory a) internal view returns (bytes memory) {
        return signDigest(pk, canonicalDigest(v, a));
    }

    /// Same signature, malleated to the high-s form: (r, N - s, v flipped). Valid for ecrecover,
    /// must be rejected by the vault.
    function toHighS(bytes memory sig) internal pure returns (bytes memory) {
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
        bytes32 highS = bytes32(N - uint256(s));
        uint8 flipped = v == 27 ? 28 : 27;
        return abi.encodePacked(r, highS, flipped);
    }
}
