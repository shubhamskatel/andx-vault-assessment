// Drives the real App with fake wallet / chain / API services: every state the spec names
// (wrong chain, account change, rejected signature, insufficient balance, pending, reverted
// receipt, stale data, reconciliation) plus safe rendering of hostile input.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Address, Hex } from 'viem';
import { App } from './App';
import type { Api, ApiAccount, ChainReader, Services, WalletAdapter, WalletState } from './services';

const A: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const B: Address = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const V: Address = '0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9';

afterEach(cleanup);

function setup(opts: { chainId?: number } = {}) {
  let emit: ((s: WalletState) => void) | null = null;
  let resolveReceipt: (r: { status: 'success' | 'reverted'; blockNumber: bigint }) => void = () => {};
  const wallet: WalletAdapter = {
    kind: 'injected',
    label: 'Fake wallet',
    connect: async () => ({ account: A, chainId: opts.chainId ?? 31337 }),
    subscribe: (cb) => { emit = cb; return () => { emit = null; }; },
    switchChain: vi.fn(async () => {}),
    signWithdraw: vi.fn(async (): Promise<Hex> => '0x5151'),
    sendWithdraw: vi.fn(async (): Promise<Hex> => '0xabc123'),
    sendDeposit: vi.fn(async (): Promise<Hex> => '0xdef456'),
  };
  const acct: ApiAccount = {
    address: A, balanceWei: '3000000000000000000', nonce: '0', indexedBlock: '10', indexedHash: '0x01',
    chainHead: '10', stale: false, staleReason: null,
  };
  const chain: ChainReader = {
    nonce: async () => 0n,
    ethBalance: async () => 10n ** 19n,
    maxFeePerGas: async () => 1_000_000_000n,
    latestTimestamp: async () => 1_000n,
    estimateWithdraw: vi.fn(async () => 60_000n),
    waitForReceipt: vi.fn(() => new Promise<{ status: 'success' | 'reverted'; blockNumber: bigint }>((r) => { resolveReceipt = r; })),
    revertReason: async () => 'The vault would reject this: InvalidNonce',
  };
  const api: Api = {
    deployment: async () => ({ chainId: 31337, address: V }),
    health: async () => ({ ready: true, dataHealthy: true, indexer: { indexedBlock: acct.indexedBlock, chainHead: '10' } }),
    account: async () => ({ ...acct }),
  };
  const services: Services = { api, chain, injected: wallet, demo: () => wallet };
  const view = render(<App services={services} />);
  return {
    view, wallet, chain, acct,
    emit: (s: WalletState) => act(() => emit?.(s)),
    receipt: (r: { status: 'success' | 'reverted'; blockNumber: bigint }) => act(() => resolveReceipt(r)),
  };
}

async function connect() {
  fireEvent.click(screen.getByText(/Connect browser wallet/));
  await screen.findByText(A);
  await screen.findByText(/3 ETH · nonce 0/);
}

async function toReview(amount = '1') {
  fireEvent.change(screen.getByLabelText('recipient'), { target: { value: B.toLowerCase() } });
  fireEvent.change(screen.getByLabelText('withdraw amount'), { target: { value: amount } });
  fireEvent.click(screen.getByText('Review'));
}

describe('web withdrawal flow', () => {
  it('review shows recipient/amount/chain/fee before signing; success is shown only after the indexer catches up', async () => {
    const t = setup();
    await connect();
    await toReview('1');
    const review = await screen.findByLabelText('review');
    expect(review.textContent).toContain(B);
    expect(review.textContent).toContain('1 ETH (1000000000000000000 wei)');
    expect(review.textContent).toContain('31337');
    expect(review.textContent).toContain('at most 0.00012 ETH'); // 120,000 gas x 1 gwei, before signing
    fireEvent.click(screen.getByText('Sign withdrawal'));
    await screen.findByText(/Signed:/);
    expect(review.textContent).toContain('0.00006 ETH (gas 60000'); // real estimate with the signature
    fireEvent.click(screen.getByText('Submit through wallet'));
    await screen.findByText(/A transaction hash is not success/);
    expect(t.wallet.sendWithdraw).toHaveBeenCalledWith(V, expect.objectContaining({ owner: A, recipient: B, amount: 10n ** 18n, nonce: 0n }), '0x5151', undefined);

    t.receipt({ status: 'success', blockNumber: 11n });
    await screen.findByText(/Included in block 11/);
    // Projection still at block 10: not reconciled.
    await new Promise((r) => setTimeout(r, 100));
    expect(screen.queryByText(/indexed at block 11/)).toBeNull();

    Object.assign(t.acct, { indexedBlock: '11', nonce: '1', balanceWei: '2000000000000000000' });
    await screen.findByText(/indexed at block 11/, undefined, { timeout: 4000 });
    expect(screen.getByText(/2 ETH · nonce 1/)).toBeTruthy();
    expect(screen.getByText(/not irreversible finality/)).toBeTruthy();
  });

  it('rejected signature shows an error and sends nothing', async () => {
    const t = setup();
    vi.mocked(t.wallet.signWithdraw).mockRejectedValueOnce(Object.assign(new Error('User rejected the request.'), { code: 4001 }));
    await connect();
    await toReview();
    fireEvent.click(await screen.findByText('Sign withdrawal'));
    await screen.findByText(/Request rejected in the wallet/);
    expect(t.wallet.sendWithdraw).not.toHaveBeenCalled();
  });

  it('a reverted receipt is reported with the decoded reason', async () => {
    const t = setup();
    await connect();
    await toReview();
    fireEvent.click(await screen.findByText('Sign withdrawal'));
    fireEvent.click(await screen.findByText('Submit through wallet'));
    await screen.findByText(/A transaction hash is not success/);
    t.receipt({ status: 'reverted', blockNumber: 12n });
    const alert = await screen.findByText(/Reverted in block 12/);
    expect(alert.textContent).toContain('InvalidNonce');
    expect(alert.textContent).toContain('No funds moved');
  });

  it('preflight failure after signing blocks submission', async () => {
    const t = setup();
    vi.mocked(t.chain.estimateWithdraw).mockRejectedValueOnce({ shortMessage: 'reverted', cause: { data: { errorName: 'Expired' } } });
    await connect();
    await toReview();
    fireEvent.click(await screen.findByText('Sign withdrawal'));
    await screen.findByText(/Preflight failed, not submitting: .*Expired/);
    expect((screen.getByText('Submit through wallet') as HTMLButtonElement).disabled).toBe(true);
  });

  it('wrong chain disables actions until the wallet switches to 31337', async () => {
    const t = setup({ chainId: 1 });
    fireEvent.click(screen.getByText(/Connect browser wallet/));
    await screen.findByText(/Wrong network/);
    expect((screen.getByText('Review') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByText('Deposit', { selector: 'button' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText('Switch network'));
    expect(t.wallet.switchChain).toHaveBeenCalled();
    t.emit({ account: A, chainId: 31337 });
    await waitFor(() => expect(screen.queryByText(/Wrong network/)).toBeNull());
    expect((screen.getByText('Review') as HTMLButtonElement).disabled).toBe(false);
  });

  it('switching wallet account during review discards the review', async () => {
    const t = setup();
    await connect();
    await toReview();
    await screen.findByLabelText('review');
    t.emit({ account: B, chainId: 31337 });
    await screen.findByText(/Wallet account or network changed/);
    expect(screen.queryByLabelText('review')).toBeNull();
    expect(screen.getByText(B)).toBeTruthy();
  });

  it('switching chain while a transaction is pending drops the late receipt', async () => {
    const t = setup();
    await connect();
    fireEvent.change(screen.getByLabelText('deposit amount'), { target: { value: '0.5' } });
    fireEvent.click(screen.getByText('Deposit', { selector: 'button' }));
    await screen.findByText(/A transaction hash is not success/);
    t.emit({ account: A, chainId: 1 });
    await screen.findByText(/Wallet account or network changed/);
    t.receipt({ status: 'success', blockNumber: 11n });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/Included in block/)).toBeNull();
    expect(screen.getByText(/No transaction in progress/)).toBeTruthy();
  });

  it('a wallet that returns the tx hash after the account changed does not resurrect the old flow', async () => {
    const t = setup();
    let resolveSend: (h: Hex) => void = () => {};
    vi.mocked(t.wallet.sendDeposit).mockImplementationOnce(() => new Promise((r) => { resolveSend = r; }));
    await connect();
    fireEvent.change(screen.getByLabelText('deposit amount'), { target: { value: '0.5' } });
    fireEvent.click(screen.getByText('Deposit', { selector: 'button' }));
    await screen.findByText(/Confirm the deposit in your wallet/);
    t.emit({ account: B, chainId: 31337 });
    await screen.findByText(/Wallet account or network changed/);
    await act(async () => resolveSend('0xfeed'));
    expect(screen.queryByText(/Pending/)).toBeNull();
    expect(t.chain.waitForReceipt).toHaveBeenCalledTimes(1); // tracking runs, but its result is dropped
    t.receipt({ status: 'success', blockNumber: 11n });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByText(/No transaction in progress/)).toBeTruthy();
  });

  it('insufficient vault balance is refused before any signature', async () => {
    const t = setup();
    await connect();
    await toReview('3.000000000000000001');
    await screen.findByText(/Insufficient vault balance/);
    expect(t.wallet.signWithdraw).not.toHaveBeenCalled();
  });

  it('stale indexed data pauses withdrawals and hostile strings render as text', async () => {
    const t = setup();
    Object.assign(t.acct, { stale: true, staleReason: '<b id="pwn">deep_reorg</b>' });
    const { container } = t.view;
    await connect().catch(() => {});
    await screen.findByText(/STALE/);
    await toReview();
    await screen.findByText(/withdrawals are paused/);
    fireEvent.change(screen.getByLabelText('recipient'), { target: { value: '<img src=x onerror="window.__pwned=1">' } });
    fireEvent.click(screen.getByText('Review'));
    await screen.findByText(/Recipient must be a 0x address/);
    expect(container.querySelector('#pwn')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('<b id="pwn">deep_reorg</b>');
  });
});
