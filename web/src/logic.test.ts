import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { DEMO_ACCOUNTS } from './config';
import { ctxKeyOf, deadlineFrom, describeError, isUnauthorized, flowReducer, initialFlow, isReconciled, type FlowState, type Review } from './flow';
import { formatWei, parseAmount, parseRecipient } from './validate';

const A = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as const;
const B = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC' as const;
const review: Review = {
  auth: { owner: A, recipient: B, amount: 10n ** 18n, nonce: 0n, deadline: 2_000_000_000n },
  vault: '0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9', chainId: 31337, maxFeePerGas: 1n, gasUpperBound: 120_000n,
};

describe('amount and recipient validation', () => {
  it('parses decimal ETH exactly, including values above 2^53 wei', () => {
    expect(parseAmount('5.009007199254740993')).toEqual({ ok: true, value: 5009007199254740993n });
    expect(parseAmount('0.000000000000000001')).toEqual({ ok: true, value: 1n });
    expect(formatWei(5009007199254740993n)).toBe('5.009007199254740993');
  });
  it('rejects zero, negatives, exponents, too many decimals and junk', () => {
    for (const bad of ['0', '0.0', '-1', '1e18', '1.0000000000000000001', '', 'abc', '1,5', ' .5', '01']) {
      expect(parseAmount(bad).ok, bad).toBe(false);
    }
  });
  it('accepts any-case addresses, rejects malformed and zero', () => {
    expect(parseRecipient(B.toLowerCase())).toEqual({ ok: true, value: B });
    expect(parseRecipient('0x123').ok).toBe(false);
    expect(parseRecipient('<img src=x onerror=alert(1)>').ok).toBe(false);
    expect(parseRecipient('0x0000000000000000000000000000000000000000').ok).toBe(false);
  });
});

describe('withdraw flow state machine', () => {
  const k1 = ctxKeyOf(A, 31337)!;
  const start = (): FlowState => flowReducer(initialFlow, { type: 'context', key: k1 });

  it('account change discards a signed authorisation and shows a notice', () => {
    let s = start();
    s = flowReducer(s, { type: 'review', key: k1, review });
    s = flowReducer(s, { type: 'sign-start', key: k1 });
    s = flowReducer(s, { type: 'signed', key: k1, signature: '0xaa', gasEstimate: 50_000n, preflightError: null });
    expect(s.step.kind).toBe('signed');
    s = flowReducer(s, { type: 'context', key: ctxKeyOf(B, 31337) });
    expect(s.step.kind).toBe('idle');
    expect(s.notice).toMatch(/changed/);
  });

  it('chain change also invalidates, and a late result from the old context is ignored', () => {
    let s = start();
    s = flowReducer(s, { type: 'review', key: k1, review });
    s = flowReducer(s, { type: 'sign-start', key: k1 });
    s = flowReducer(s, { type: 'context', key: ctxKeyOf(A, 1) });
    // The wallet returns the signature after the switch: dropped.
    s = flowReducer(s, { type: 'signed', key: k1, signature: '0xaa', gasEstimate: 1n, preflightError: null });
    expect(s.step.kind).toBe('idle');
  });

  it('a transaction hash returned after the account/chain changed is not shown as pending', () => {
    let s = flowReducer(start(), { type: 'send-start', key: k1, op: 'deposit' });
    s = flowReducer(s, { type: 'context', key: ctxKeyOf(A, 1) });
    s = flowReducer(s, { type: 'sent', key: k1, op: 'deposit', hash: '0x01' });
    expect(s.step.kind).toBe('idle');
    s = flowReducer(s, { type: 'failed', key: k1, op: 'deposit', message: 'late' });
    expect(s.step.kind).toBe('idle');
  });

  it('receipt: success -> included (not done); reverted -> reverted with reason', () => {
    let s = flowReducer(start(), { type: 'sent', key: k1, op: 'withdraw', hash: '0x01', signedNonce: 0n });
    const ok = flowReducer(s, { type: 'receipt', key: k1, hash: '0x01', status: 'success', blockNumber: 9n });
    expect(ok.step.kind).toBe('included');
    s = flowReducer(s, { type: 'receipt', key: k1, hash: '0x01', status: 'reverted', blockNumber: 9n, reason: 'InvalidNonce' });
    expect(s.step).toMatchObject({ kind: 'reverted', reason: 'InvalidNonce' });
  });

  it('a receipt for another hash does not change the pending transaction', () => {
    const s = flowReducer(start(), { type: 'sent', key: k1, op: 'deposit', hash: '0x01' });
    expect(flowReducer(s, { type: 'receipt', key: k1, hash: '0x02', status: 'success', blockNumber: 1n })).toBe(s);
  });

  it('reconciled only when the projection reached the block, is not stale, and the nonce moved', () => {
    const step = { blockNumber: 10n, op: 'withdraw' as const, signedNonce: 0n };
    expect(isReconciled({ indexedBlock: '9', stale: false, nonce: '1' }, step)).toBe(false);
    expect(isReconciled({ indexedBlock: '10', stale: true, nonce: '1' }, step)).toBe(false);
    expect(isReconciled({ indexedBlock: '10', stale: false, nonce: '0' }, step)).toBe(false);
    expect(isReconciled({ indexedBlock: '10', stale: false, nonce: '1' }, step)).toBe(true);
    expect(isReconciled({ indexedBlock: '10', stale: false, nonce: '0' }, { blockNumber: 10n, op: 'deposit' })).toBe(true);
  });

  it('describes wallet rejection and decoded vault errors', () => {
    expect(describeError({ code: 4001, message: 'User rejected' })).toMatch(/rejected in the wallet/);
    expect(describeError({ shortMessage: 'reverted', cause: { data: { errorName: 'InsufficientBalance' } } })).toMatch(/InsufficientBalance/);
    const unauthorized = { shortMessage: 'The requested method and/or account has not been authorized by the user.', cause: { code: 4100 } };
    expect(isUnauthorized(unauthorized)).toBe(true);
    expect(describeError(unauthorized)).toMatch(/not authorised this site/);
  });
});

describe('deadline', () => {
  it('uses the wall clock when the chain has been idle (stale latest block), else the block time', () => {
    expect(deadlineFrom(1_000n, 5_000_000, 600)).toBe(5_600n); // block at t=1000, now t=5000
    expect(deadlineFrom(9_000n, 5_000_000, 600)).toBe(9_600n); // chain clock ahead (e.g. evm_increaseTime)
  });
});

describe('demo wallet keys (TEST-ONLY anvil keys)', () => {
  it('each key derives the address it is labeled with', () => {
    for (const d of DEMO_ACCOUNTS) expect(privateKeyToAccount(d.privateKey).address).toBe(d.address);
  });
});
