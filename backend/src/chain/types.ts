// What the indexer needs from a chain. The production implementation is viemSource.ts; tests
// use a scripted fake chain to inject reorgs, duplicate/out-of-order logs, inconsistent
// responses, timeouts and 429s.

export interface Header {
  number: bigint;
  hash: string; // lowercase 0x-hex
  parentHash: string;
}

export interface VaultLog {
  blockNumber: bigint;
  blockHash: string;
  txHash: string;
  txIndex: number;
  logIndex: number;
  kind: 'deposit' | 'withdrawal';
  owner: string; // lowercase
  recipient: string | null; // lowercase; null for deposits
  amount: bigint;
  nonce: bigint | null; // null for deposits
  removed?: boolean;
}

export interface ChainSource {
  getHeadNumber(): Promise<bigint>;
  /** null when the chain has no block at that height (e.g. it got shorter). */
  getHeader(n: bigint): Promise<Header | null>;
  /** Vault logs in [from, to] for the contract. Order and uniqueness are NOT trusted. */
  getLogs(from: bigint, to: bigint): Promise<VaultLog[]>;
}

/** Transient RPC failure (timeout, 429, connection error). Retried via the scheduler. */
export class RpcError extends Error {
  constructor(
    message: string,
    readonly kind: 'timeout' | 'rate_limited' | 'unavailable' | 'other' = 'other',
  ) {
    super(message);
  }
}

/** The node returned data that does not fit together (log/header hash mismatch, broken parent links). */
export class InconsistentResponseError extends Error {}
