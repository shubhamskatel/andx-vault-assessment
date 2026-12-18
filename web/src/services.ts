// I/O boundary. The App only talks to these interfaces, so tests can drive every state with fakes.
import {
  createPublicClient, createWalletClient, custom, http, numberToHex,
  type Address, type EIP1193Provider, type Hex, type PublicClient, type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { anvilChain, CHAIN_ID, domainFor, rpcUrl, vaultAbi, withdrawTypes } from './config';
import { describeError, isUnauthorized, type WithdrawAuth } from './flow';

export interface WalletState { account: Address | null; chainId: number | null }

export interface WalletAdapter {
  kind: 'injected' | 'demo';
  label: string;
  connect(): Promise<WalletState>;
  subscribe(cb: (s: WalletState) => void): () => void;
  switchChain(): Promise<void>;
  signWithdraw(vault: Address, auth: WithdrawAuth): Promise<Hex>;
  sendWithdraw(vault: Address, auth: WithdrawAuth, signature: Hex, gas?: bigint): Promise<Hex>;
  sendDeposit(vault: Address, value: bigint): Promise<Hex>;
}

export interface ChainReader {
  nonce(vault: Address, owner: Address): Promise<bigint>;
  ethBalance(addr: Address): Promise<bigint>;
  maxFeePerGas(): Promise<bigint>;
  latestTimestamp(): Promise<bigint>;
  /** Real eth_estimateGas with the signature: also a preflight that surfaces the vault's custom error. */
  estimateWithdraw(vault: Address, auth: WithdrawAuth, signature: Hex, from: Address): Promise<bigint>;
  waitForReceipt(hash: Hex): Promise<{ status: 'success' | 'reverted'; blockNumber: bigint }>;
  /** Best effort: re-simulate a reverted withdrawal at its block to name the custom error. */
  revertReason(vault: Address, auth: WithdrawAuth, signature: Hex, from: Address, blockNumber: bigint): Promise<string | null>;
}

export interface ApiAccount {
  address: string; balanceWei: string; nonce: string; indexedBlock: string; indexedHash: string;
  chainHead: string | null; stale: boolean; staleReason: string | null;
}
export interface ApiHealth {
  ready: boolean; dataHealthy: boolean;
  indexer?: { status?: string; reason?: string | null; indexedBlock?: string; chainHead?: string; lagBlocks?: string };
}
export interface Api {
  deployment(): Promise<{ chainId: number; address: Address } | null>;
  health(): Promise<ApiHealth>;
  account(addr: Address): Promise<ApiAccount>;
}

export interface Services {
  api: Api;
  chain: ChainReader;
  injected: WalletAdapter | null;
  demo(privateKey: Hex, label: string): WalletAdapter;
}

// ---------------------------------------------------------------- API (same origin, via nginx /api)
async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url, { cache: 'no-store' });
  const body = (await r.json().catch(() => null)) as (T & { code?: string; message?: string }) | null;
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status} ${body?.code ?? ''} ${body?.message ?? ''}`.trim());
  return body as T;
}

/** base = '' in the browser (same origin); an absolute URL for the live test outside a browser. */
export const makeHttpApi = (base = ''): Api => ({
  async deployment() {
    const r = await fetch(`${base}/deployments/deployments.json`, { cache: 'no-store' });
    if (!r.ok) return null;
    const d = (await r.json()) as { chainId: number; address: Address };
    return { chainId: Number(d.chainId), address: d.address };
  },
  health: () => fetch(`${base}/api/health`, { cache: 'no-store' }).then((r) => r.json() as Promise<ApiHealth>),
  account: (addr) => getJson<ApiAccount>(`${base}/api/v1/accounts/${addr}`),
});
export const httpApi = makeHttpApi();

// ---------------------------------------------------------------- chain reads (same origin /rpc)
export function viemChainReader(url: string = rpcUrl()): ChainReader {
  const client: PublicClient = createPublicClient({ chain: anvilChain, transport: http(url) });
  return {
    nonce: (vault, owner) => client.readContract({ address: vault, abi: vaultAbi, functionName: 'nonces', args: [owner] }),
    ethBalance: (addr) => client.getBalance({ address: addr }),
    async maxFeePerGas() {
      const f = await client.estimateFeesPerGas();
      return f.maxFeePerGas ?? f.gasPrice ?? 0n;
    },
    async latestTimestamp() {
      return (await client.getBlock({ blockTag: 'latest' })).timestamp;
    },
    estimateWithdraw: (vault, auth, signature, from) =>
      client.estimateContractGas({ address: vault, abi: vaultAbi, functionName: 'withdraw', args: [auth, signature], account: from }),
    async waitForReceipt(hash) {
      const r = await client.waitForTransactionReceipt({ hash, pollingInterval: 500 });
      return { status: r.status, blockNumber: r.blockNumber };
    },
    async revertReason(vault, auth, signature, from, blockNumber) {
      try {
        await client.simulateContract({ address: vault, abi: vaultAbi, functionName: 'withdraw', args: [auth, signature], account: from, blockNumber });
        return null;
      } catch (e) {
        return describeError(e);
      }
    },
  };
}

// ---------------------------------------------------------------- browser wallet (EIP-1193, e.g. MetaMask)
export function injectedWallet(provider: EIP1193Provider): WalletAdapter {
  const wallet: WalletClient = createWalletClient({ transport: custom(provider) });
  let state: WalletState = { account: null, chainId: null };
  const readState = async (): Promise<WalletState> => {
    const [accounts, chainHex] = await Promise.all([
      provider.request({ method: 'eth_accounts' }) as Promise<Address[]>,
      provider.request({ method: 'eth_chainId' }) as Promise<Hex>,
    ]);
    state = { account: accounts[0] ?? null, chainId: Number(chainHex) };
    return state;
  };
  const account = () => {
    if (!state.account) throw new Error('No wallet account connected');
    return state.account;
  };
  // EIP-1193 4100 = "not authorized": the site lacks permission for this account or network (e.g. the
  // network/account was switched inside the wallet after connecting). Ask for permission again and
  // retry once with the account the wallet now reports.
  const authorized = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (!isUnauthorized(e)) throw e;
      await provider.request({ method: 'eth_requestAccounts' });
      await readState();
      return fn();
    }
  };
  return {
    kind: 'injected',
    label: 'Browser wallet',
    async connect() {
      await provider.request({ method: 'eth_requestAccounts' });
      return readState();
    },
    subscribe(cb) {
      const onAccounts = () => void readState().then(cb);
      const onChain = () => void readState().then(cb);
      provider.on('accountsChanged', onAccounts);
      provider.on('chainChanged', onChain);
      return () => {
        provider.removeListener('accountsChanged', onAccounts);
        provider.removeListener('chainChanged', onChain);
      };
    },
    async switchChain() {
      const chainId = numberToHex(CHAIN_ID);
      try {
        await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] });
      } catch (e) {
        if ((e as { code?: number }).code !== 4902) throw e;
        await provider.request({
          method: 'wallet_addEthereumChain',
          params: [{ chainId, chainName: 'Anvil (local test chain)', nativeCurrency: { name: 'Test Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: ['http://127.0.0.1:8545'] }],
        });
      }
    },
    signWithdraw: (vault, auth) => authorized(() =>
      wallet.signTypedData({ account: account(), domain: domainFor(vault), types: withdrawTypes, primaryType: 'Withdraw', message: auth })),
    // `chain` makes viem assert the wallet is still on 31337 at send time (ChainMismatchError otherwise).
    sendWithdraw: (vault, auth, signature, gas) => authorized(() =>
      wallet.writeContract({ account: account(), chain: anvilChain, address: vault, abi: vaultAbi, functionName: 'withdraw', args: [auth, signature], gas })),
    sendDeposit: (vault, value) => authorized(() =>
      wallet.writeContract({ account: account(), chain: anvilChain, address: vault, abi: vaultAbi, functionName: 'deposit', value })),
  };
}

// ---------------------------------------------------------------- TEST-ONLY demo wallet (anvil keys)
export function demoWallet(privateKey: Hex, label: string, url: string = rpcUrl()): WalletAdapter {
  const acct = privateKeyToAccount(privateKey);
  const wallet = createWalletClient({ account: acct, chain: anvilChain, transport: http(url) });
  const state: WalletState = { account: acct.address, chainId: CHAIN_ID };
  return {
    kind: 'demo',
    label: `Demo wallet: ${label} (TEST-ONLY key)`,
    connect: async () => state,
    subscribe: () => () => {},
    switchChain: async () => {},
    signWithdraw: (vault, auth) =>
      wallet.signTypedData({ domain: domainFor(vault), types: withdrawTypes, primaryType: 'Withdraw', message: auth }),
    sendWithdraw: (vault, auth, signature, gas) =>
      wallet.writeContract({ address: vault, abi: vaultAbi, functionName: 'withdraw', args: [auth, signature], gas }),
    sendDeposit: (vault, value) => wallet.writeContract({ address: vault, abi: vaultAbi, functionName: 'deposit', value }),
  };
}

export function defaultServices(): Services {
  const eth = (globalThis as { ethereum?: EIP1193Provider }).ethereum;
  return { api: httpApi, chain: viemChainReader(), injected: eth ? injectedWallet(eth) : null, demo: (pk, label) => demoWallet(pk, label) };
}
