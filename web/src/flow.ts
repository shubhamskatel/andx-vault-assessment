// Pure state machine for one user action (deposit or withdrawal). No I/O here, so every rule below
// is unit-tested in flow.test.ts.
//
// Invalidation rule: every async step captures the context key (account + chain) it started under
// and passes it back with its result. If the wallet account or chain changed in between, the result
// is DROPPED and the flow is reset, so a signature or receipt can never be shown or used for a
// different account/chain than the one that produced it.
//
// Confirmation policy: a receipt with status=success means "included" (1 local confirmation), not
// done. The UI shows "indexed" only after the API's projection has committed that block (and, for a
// withdrawal, the owner's nonce moved past the signed nonce). Anvil has no finality and the indexer
// repairs reorgs up to 3 blocks, so the UI never claims irreversibility.
import type { Address, Hex } from 'viem';

export type Op = 'deposit' | 'withdraw';

export interface WithdrawAuth {
  owner: Address;
  recipient: Address;
  amount: bigint;
  nonce: bigint;
  deadline: bigint;
}

export interface Review {
  auth: WithdrawAuth;
  vault: Address;
  chainId: number;
  maxFeePerGas: bigint;
  gasUpperBound: bigint;
}

export type Step =
  | { kind: 'idle' }
  | { kind: 'review'; review: Review }
  | { kind: 'signing'; review: Review }
  | { kind: 'signed'; review: Review; signature: Hex; gasEstimate: bigint | null; preflightError: string | null }
  | { kind: 'sending'; op: Op }
  | { kind: 'pending'; op: Op; hash: Hex; signedNonce?: bigint }
  | { kind: 'included'; op: Op; hash: Hex; blockNumber: bigint; signedNonce?: bigint }
  | { kind: 'indexed'; op: Op; hash: Hex; blockNumber: bigint }
  | { kind: 'reverted'; op: Op; hash: Hex; blockNumber: bigint; reason: string | null }
  | { kind: 'error'; op: Op; message: string };

export interface FlowState {
  ctxKey: string | null;
  step: Step;
  notice: string | null;
  /** The last signed withdrawal, kept only so the demo can show that a replay is rejected. */
  lastSubmitted: { auth: WithdrawAuth; signature: Hex; vault: Address } | null;
}

export const initialFlow: FlowState = { ctxKey: null, step: { kind: 'idle' }, notice: null, lastSubmitted: null };

export const ctxKeyOf = (account: Address | null, chainId: number | null): string | null =>
  account && chainId !== null ? `${account.toLowerCase()}@${chainId}` : null;

export type FlowEvent =
  | { type: 'context'; key: string | null }
  | { type: 'reset' }
  | { type: 'review'; key: string; review: Review }
  | { type: 'sign-start'; key: string }
  | { type: 'signed'; key: string; signature: Hex; gasEstimate: bigint | null; preflightError: string | null }
  | { type: 'send-start'; key: string; op: Op }
  | { type: 'sent'; key: string; op: Op; hash: Hex; signedNonce?: bigint; submitted?: FlowState['lastSubmitted'] }
  | { type: 'receipt'; key: string; hash: Hex; status: 'success' | 'reverted'; blockNumber: bigint; reason?: string | null }
  | { type: 'indexed'; key: string; hash: Hex }
  | { type: 'failed'; key: string; op: Op; message: string };

export function flowReducer(s: FlowState, e: FlowEvent): FlowState {
  if (e.type === 'context') {
    if (e.key === s.ctxKey) return s;
    const hadWork = s.step.kind !== 'idle';
    return {
      ctxKey: e.key,
      step: { kind: 'idle' },
      lastSubmitted: null,
      notice: s.ctxKey !== null && hadWork
        ? 'Wallet account or network changed: the open review/signature/transaction view was discarded. Check the new account before continuing.'
        : null,
    };
  }
  if (e.type === 'reset') return { ...s, step: { kind: 'idle' }, notice: null };
  // Results from a previous account/chain are ignored.
  if (e.key !== s.ctxKey) return s;

  const st = s.step;
  switch (e.type) {
    case 'review':
      return { ...s, notice: null, step: { kind: 'review', review: e.review } };
    case 'sign-start':
      return st.kind === 'review' ? { ...s, step: { kind: 'signing', review: st.review } } : s;
    case 'signed':
      return st.kind === 'signing'
        ? { ...s, step: { kind: 'signed', review: st.review, signature: e.signature, gasEstimate: e.gasEstimate, preflightError: e.preflightError } }
        : s;
    case 'send-start':
      return { ...s, step: { kind: 'sending', op: e.op } };
    case 'sent':
      return {
        ...s,
        lastSubmitted: e.submitted ?? s.lastSubmitted,
        step: { kind: 'pending', op: e.op, hash: e.hash, signedNonce: e.signedNonce },
      };
    case 'receipt':
      if (st.kind !== 'pending' || st.hash !== e.hash) return s;
      return e.status === 'success'
        ? { ...s, step: { kind: 'included', op: st.op, hash: st.hash, blockNumber: e.blockNumber, signedNonce: st.signedNonce } }
        : { ...s, step: { kind: 'reverted', op: st.op, hash: st.hash, blockNumber: e.blockNumber, reason: e.reason ?? null } };
    case 'indexed':
      return st.kind === 'included' && st.hash === e.hash
        ? { ...s, step: { kind: 'indexed', op: st.op, hash: st.hash, blockNumber: st.blockNumber } }
        : s;
    case 'failed':
      return { ...s, step: { kind: 'error', op: e.op, message: e.message } };
  }
}

/**
 * Deadline for a new authorisation. The next block's timestamp is at least the wall clock (anvil
 * mines on demand with the current time), so basing it on the latest block alone can produce an
 * already-expired signature when the chain has been idle. Use the later of the two.
 */
export function deadlineFrom(latestBlockTs: bigint, nowMs: number, seconds: number): bigint {
  const wall = BigInt(Math.floor(nowMs / 1000));
  return (latestBlockTs > wall ? latestBlockTs : wall) + BigInt(seconds);
}

/** The API projection has caught up with an included transaction. */
export function isReconciled(
  account: { indexedBlock: string; stale: boolean; nonce: string },
  step: { blockNumber: bigint; op: Op; signedNonce?: bigint },
): boolean {
  if (account.stale) return false;
  if (BigInt(account.indexedBlock) < step.blockNumber) return false;
  if (step.op === 'withdraw' && step.signedNonce !== undefined) return BigInt(account.nonce) > step.signedNonce;
  return true;
}

type ErrLike = { code?: number; name?: string; shortMessage?: string; message?: string; cause?: unknown; data?: { errorName?: string } };
const causes = (err: unknown): ErrLike[] => {
  const out: ErrLike[] = [];
  for (let c = err as ErrLike | undefined, i = 0; c && i < 6; c = c.cause as ErrLike | undefined, i++) out.push(c);
  return out;
};

/** EIP-1193 4100: the wallet has not authorised this site for the account/network in use. */
export const isUnauthorized = (err: unknown): boolean => causes(err).some((c) => c.code === 4100 || c.name === 'UnauthorizedProviderError');

/** Human message for wallet / RPC errors. Never echoes raw HTML; React renders it as text. */
export function describeError(err: unknown): string {
  const e = err as { code?: number; name?: string; shortMessage?: string; message?: string; cause?: unknown; data?: { errorName?: string } };
  const chain: typeof e[] = [];
  for (let c: typeof e | undefined = e, i = 0; c && i < 6; c = c.cause as typeof e | undefined, i++) chain.push(c);
  if (chain.some((c) => c.code === 4001 || c.name === 'UserRejectedRequestError')) return 'Request rejected in the wallet. Nothing was signed or sent.';
  if (chain.some((c) => c.code === 4100 || c.name === 'UnauthorizedProviderError')) {
    return 'The wallet has not authorised this site for the current account or network. In the wallet, connect this site to the account and to the Anvil (31337) network, or press Disconnect and connect again.';
  }
  const named = chain.find((c) => c.data?.errorName)?.data?.errorName;
  if (named) return `The vault would reject this: ${named}`;
  const short = chain.find((c) => c.shortMessage)?.shortMessage;
  return (short ?? e?.message ?? String(err)).slice(0, 300);
}
