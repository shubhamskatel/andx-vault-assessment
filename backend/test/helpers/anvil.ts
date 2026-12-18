// Throwaway anvil + deployed AndxVault for real-chain integration tests.
// Keys come from anvil's public default mnemonic: TEST-ONLY.
import { type ChildProcess, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  type Account,
  type Address,
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeFunctionData,
  type Hex,
  http,
  type PublicClient,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

export const ANVIL_TEST_MNEMONIC = 'test test test test test test test test test test test junk';
export const account = (i: number) => mnemonicToAccount(ANVIL_TEST_MNEMONIC, { addressIndex: i });

const artifact = JSON.parse(
  readFileSync(new URL('../../../contracts/out/AndxVault.sol/AndxVault.json', import.meta.url), 'utf8'),
) as { abi: unknown[]; bytecode: { object: Hex } };
export const vaultAbi = artifact.abi as readonly unknown[];

export const WITHDRAW_TYPES = {
  Withdraw: [
    { name: 'owner', type: 'address' },
    { name: 'recipient', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

export interface WithdrawAuth {
  owner: Address;
  recipient: Address;
  amount: bigint;
  nonce: bigint;
  deadline: bigint;
}

export interface AnvilEnv {
  url: string;
  pub: PublicClient;
  test: ReturnType<typeof createTestClient>;
  vault: Address;
  deploymentBlock: bigint;
  stop: () => Promise<void>;
  sign: (owner: ReturnType<typeof account>, auth: WithdrawAuth) => Promise<Hex>;
  deposit: (from: Account, value: bigint) => Promise<Hex>;
  /** Sign (locally) a withdraw() transaction from `submitter`; returns the raw bytes for (re)broadcast. */
  signWithdrawTx: (submitter: ReturnType<typeof account>, auth: WithdrawAuth, sig: Hex) => Promise<Hex>;
  sendRaw: (raw: Hex) => Promise<Hex>;
  read: (fn: 'balances' | 'nonces', who: Address) => Promise<bigint>;
  totalLiability: () => Promise<bigint>;
}

export async function startAnvil(): Promise<AnvilEnv> {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const proc: ChildProcess = spawn('anvil', ['--port', String(port), '--chain-id', '31337', '--accounts', '30', '--silent'], {
    stdio: 'ignore',
  });
  const url = `http://127.0.0.1:${port}`;
  const transport = http(url, { retryCount: 0 });
  const pub = createPublicClient({ chain: foundry, transport, cacheTime: 0 }) as PublicClient;
  for (let i = 0; ; i++) {
    try {
      await pub.getBlockNumber();
      break;
    } catch {
      if (i > 100) throw new Error('anvil did not start');
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const test = createTestClient({ chain: foundry, mode: 'anvil', transport });
  const wallet = (a: Account) => createWalletClient({ chain: foundry, transport, account: a });

  const deployer = account(0);
  const deployHash = await wallet(deployer).deployContract({ abi: vaultAbi, bytecode: artifact.bytecode.object });
  const rcpt = await pub.waitForTransactionReceipt({ hash: deployHash });
  const vault = rcpt.contractAddress!;

  const env: AnvilEnv = {
    url,
    pub,
    test,
    vault,
    deploymentBlock: rcpt.blockNumber,
    stop: async () => {
      proc.kill('SIGTERM');
      await new Promise((r) => proc.once('exit', r));
    },
    sign: (owner, auth) =>
      owner.signTypedData({
        domain: { name: 'AndX Vault', version: '1', chainId: 31337, verifyingContract: vault },
        types: WITHDRAW_TYPES,
        primaryType: 'Withdraw',
        message: auth,
      }),
    deposit: (from, value) =>
      wallet(from).sendTransaction({
        to: vault,
        value,
        data: encodeFunctionData({ abi: vaultAbi, functionName: 'deposit' }),
        gas: 100_000n,
      }),
    signWithdrawTx: async (submitter, auth, sig) => {
      const req = await pub.prepareTransactionRequest({
        chain: foundry,
        account: submitter,
        to: vault,
        data: encodeFunctionData({ abi: vaultAbi, functionName: 'withdraw', args: [auth, sig] }),
        gas: 200_000n, // explicit: no estimation against pending state
      });
      return submitter.signTransaction(req as Parameters<typeof submitter.signTransaction>[0]);
    },
    sendRaw: (raw) => pub.sendRawTransaction({ serializedTransaction: raw }),
    read: (fn, who) => pub.readContract({ address: vault, abi: vaultAbi, functionName: fn, args: [who] }) as Promise<bigint>,
    totalLiability: () => pub.readContract({ address: vault, abi: vaultAbi, functionName: 'totalLiability' }) as Promise<bigint>,
  };
  return env;
}
