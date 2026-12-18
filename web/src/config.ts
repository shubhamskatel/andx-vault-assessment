import { defineChain, type Address, type Hex } from 'viem';

export const CHAIN_ID = 31337;

/** Browser RPC goes through the same origin (nginx /rpc -> anvil), so no CORS and no port guessing. */
export const rpcUrl = (): string => new URL('/rpc', globalThis.location?.origin ?? 'http://127.0.0.1:15173').toString();

export const anvilChain = defineChain({
  id: CHAIN_ID,
  name: 'Anvil (local test chain)',
  nativeCurrency: { name: 'Test Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['http://127.0.0.1:8545'] } },
});

export const vaultAbi = [
  { type: 'function', name: 'deposit', stateMutability: 'payable', inputs: [], outputs: [] },
  {
    type: 'function', name: 'withdraw', stateMutability: 'nonpayable', outputs: [],
    inputs: [
      {
        name: 'auth', type: 'tuple',
        components: [
          { name: 'owner', type: 'address' }, { name: 'recipient', type: 'address' }, { name: 'amount', type: 'uint256' },
          { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
        ],
      },
      { name: 'signature', type: 'bytes' },
    ],
  },
  { type: 'function', name: 'nonces', stateMutability: 'view', inputs: [{ name: 'owner', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'balances', stateMutability: 'view', inputs: [{ name: 'owner', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'error', name: 'ZeroDeposit', inputs: [] },
  { type: 'error', name: 'ZeroAddress', inputs: [] },
  { type: 'error', name: 'ZeroAmount', inputs: [] },
  { type: 'error', name: 'Expired', inputs: [{ name: 'deadline', type: 'uint256' }, { name: 'timestamp', type: 'uint256' }] },
  { type: 'error', name: 'InvalidNonce', inputs: [{ name: 'expected', type: 'uint256' }, { name: 'provided', type: 'uint256' }] },
  { type: 'error', name: 'InsufficientBalance', inputs: [{ name: 'available', type: 'uint256' }, { name: 'requested', type: 'uint256' }] },
  { type: 'error', name: 'InvalidSignature', inputs: [] },
  { type: 'error', name: 'TransferFailed', inputs: [] },
] as const;

export const withdrawTypes = {
  Withdraw: [
    { name: 'owner', type: 'address' }, { name: 'recipient', type: 'address' }, { name: 'amount', type: 'uint256' },
    { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
  ],
} as const;

export const domainFor = (vault: Address) => ({ name: 'AndX Vault', version: '1', chainId: CHAIN_ID, verifyingContract: vault }) as const;

/**
 * TEST-ONLY demo accounts: anvil's well-known default mnemonic ("test test ... junk"), indexes 1-4.
 * Public knowledge, worthless outside a local chain. NEVER put a real key here.
 */
export const DEMO_ACCOUNTS: { label: string; address: Address; privateKey: Hex }[] = [
  { label: 'Alice (anvil #1)', address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', privateKey: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' },
  { label: 'Bob (anvil #2)', address: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC', privateKey: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a' },
  { label: 'Carol (anvil #3)', address: '0x90F79bf6EB2c4f870365E785982E1f101E93b906', privateKey: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6' },
  { label: 'Dave (anvil #4)', address: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65', privateKey: '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a' },
];

/** Upper bound shown BEFORE signing (no valid signature exists yet to estimate with). After signing,
 *  the UI runs a real eth_estimateGas with the signature and shows that instead. */
export const WITHDRAW_GAS_UPPER_BOUND = 120_000n;
/** Signed authorisations expire quickly so a leaked signature has a short life. */
export const DEADLINE_SECONDS = 600;
