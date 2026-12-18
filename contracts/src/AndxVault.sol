// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IAndxVault} from "./IAndxVault.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

/// @title AndxVault
/// @notice Native-ETH vault. Users deposit, then authorise withdrawals with an EIP-712 signature
///         that any account may submit. No admin, no sweep, no minting.
/// @dev Invariants (tested in test/invariant):
///      - totalLiability == sum of balances
///      - address(this).balance >= totalLiability (forced ETH can make it strictly greater)
///      - each (owner, nonce) authorises at most one successful withdrawal
contract AndxVault is IAndxVault, EIP712, ReentrancyGuardTransient {
    bytes32 public constant WITHDRAW_TYPEHASH =
        keccak256("Withdraw(address owner,address recipient,uint256 amount,uint256 nonce,uint256 deadline)");

    mapping(address owner => uint256) public balances;
    mapping(address owner => uint256) public nonces;
    uint256 public totalLiability;

    error ZeroDeposit();
    error ZeroAddress();
    error ZeroAmount();
    error Expired(uint256 deadline, uint256 timestamp);
    error InvalidNonce(uint256 expected, uint256 provided);
    error InsufficientBalance(uint256 available, uint256 requested);
    error InvalidSignature();
    error TransferFailed();

    constructor() EIP712("AndX Vault", "1") {}

    /// @notice Credit msg.sender with exactly msg.value.
    /// @dev nonReentrant: a withdrawal recipient cannot re-enter through deposit during its callback.
    function deposit() external payable nonReentrant {
        if (msg.value == 0) revert ZeroDeposit();
        balances[msg.sender] += msg.value;
        totalLiability += msg.value;
        emit Deposited(msg.sender, msg.value);
    }

    /// @notice Execute a withdrawal signed by `auth.owner`. Callable by anyone; no relayer fee.
    /// @dev Checks -> effects -> interaction. Accounting is final before the external call, so a
    ///      re-entrant or view-reading recipient observes the post-withdrawal state; the guard is an
    ///      extra layer, not what makes the accounting correct. A failed transfer reverts everything,
    ///      including the nonce increment.
    function withdraw(Withdraw calldata auth, bytes calldata signature) external nonReentrant {
        if (auth.owner == address(0) || auth.recipient == address(0)) revert ZeroAddress();
        if (auth.amount == 0) revert ZeroAmount();
        // Inclusive: a deadline equal to the block timestamp is still valid.
        if (block.timestamp > auth.deadline) revert Expired(auth.deadline, block.timestamp);

        uint256 nonce = nonces[auth.owner];
        if (auth.nonce != nonce) revert InvalidNonce(nonce, auth.nonce);

        uint256 balance = balances[auth.owner];
        if (auth.amount > balance) revert InsufficientBalance(balance, auth.amount);

        // tryRecoverCalldata rejects lengths other than 65, high-s values and invalid v / r.
        // A zero-address recovery comes back as an error too, and the owner is nonzero anyway.
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(_digest(auth), signature);
        if (err != ECDSA.RecoverError.NoError || signer != auth.owner) revert InvalidSignature();

        // Effects. amount <= balance was checked above; liability >= any single balance.
        unchecked {
            balances[auth.owner] = balance - auth.amount;
        }
        totalLiability -= auth.amount;
        nonces[auth.owner] = nonce + 1;
        emit Withdrawn(auth.owner, auth.recipient, auth.amount, nonce);

        // Interaction last.
        (bool ok,) = auth.recipient.call{value: auth.amount}("");
        if (!ok) revert TransferFailed();
    }

    /// @notice The exact EIP-712 digest the owner must sign for `auth`.
    function digest(Withdraw calldata auth) external view returns (bytes32) {
        return _digest(auth);
    }

    /// @notice EIP-712 domain separator (name "AndX Vault", version "1", chainid, this address).
    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function _digest(Withdraw calldata auth) private view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(WITHDRAW_TYPEHASH, auth.owner, auth.recipient, auth.amount, auth.nonce, auth.deadline))
        );
    }

    // No receive()/fallback(): plain ETH transfers revert. ETH can still be forced in
    // (selfdestruct, coinbase), which is why backing is >= liability, not ==.
}
