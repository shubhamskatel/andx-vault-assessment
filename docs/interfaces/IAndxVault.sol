// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
interface IAndxVault {
    struct Withdraw { address owner; address recipient; uint256 amount; uint256 nonce; uint256 deadline; }
    event Deposited(address indexed owner, uint256 amount);
    event Withdrawn(address indexed owner, address indexed recipient, uint256 amount, uint256 nonce);
    function deposit() external payable;
    function withdraw(Withdraw calldata auth, bytes calldata signature) external;
    function digest(Withdraw calldata auth) external view returns (bytes32);
    function balances(address owner) external view returns (uint256);
    function nonces(address owner) external view returns (uint256);
    function totalLiability() external view returns (uint256);
}
