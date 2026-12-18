// Scripted in-memory chain for indexer tests. Lets a test mine blocks with vault events, replace
// a branch (reorg), and inject faults: RPC timeout / 429, duplicate or shuffled log delivery,
// logs carrying a hash that does not match the header, and a branch change in the middle of a scan.
import { keccak256, toHex } from 'viem';
import { type ChainSource, type Header, RpcError, type VaultLog } from '../../src/chain/types.js';

export const h = (label: string) => keccak256(toHex(label)); // deterministic 32-byte hex "hash"
export const addr = (label: string) => `0x${keccak256(toHex(`addr:${label}`)).slice(26)}`;

export type EventSpec =
  | { kind: 'deposit'; owner: string; amount: bigint; tx?: string }
  | { kind: 'withdrawal'; owner: string; recipient: string; amount: bigint; nonce: bigint; tx?: string };

type Fault = { method: 'head' | 'header' | 'logs'; error: RpcError };

export class FakeChain implements ChainSource {
  readonly headers: Header[] = [];
  private readonly logsByHash = new Map<string, VaultLog[]>();
  private faults: Fault[] = [];
  duplicateLogs = false;
  shuffleLogs = false;
  /** Next getLogs response reports this wrong block hash for its first log. */
  corruptNextLogHash = false;
  /** Called after getLogs returns and before the indexer re-reads the last header. */
  onAfterGetLogs: (() => void) | null = null;
  calls = { head: 0, header: 0, logs: 0 };
  private txCounter = 0;

  constructor(emptyBlocks = 1) {
    // genesis + optional empty blocks
    for (let i = 0; i < emptyBlocks; i++) this.mine([], `empty:${i}`);
  }

  get tip(): Header {
    return this.headers[this.headers.length - 1]!;
  }

  /** Mine one block containing the given events (one tx per event, logIndex 0). */
  mine(events: EventSpec[], hashLabel?: string): Header {
    const number = BigInt(this.headers.length);
    const parentHash = number === 0n ? h('parent-of-genesis') : this.tip.hash;
    const hash = h(hashLabel ?? `block:${number}:${this.txCounter}:${Math.random()}`);
    const header = { number, hash, parentHash };
    this.headers.push(header);
    this.logsByHash.set(
      hash,
      events.map((e, i) => ({
        blockNumber: number,
        blockHash: hash,
        txHash: h(e.tx ?? `tx:${this.txCounter++}`),
        txIndex: i,
        logIndex: i,
        kind: e.kind,
        owner: e.owner,
        recipient: e.kind === 'withdrawal' ? e.recipient : null,
        amount: e.amount,
        nonce: e.kind === 'withdrawal' ? e.nonce : null,
      })),
    );
    return header;
  }

  /** Drop every block above `keepUpTo`; subsequent mine() calls build the replacement branch. */
  rewindTo(keepUpTo: bigint): void {
    while (BigInt(this.headers.length - 1) > keepUpTo) {
      const gone = this.headers.pop()!;
      this.logsByHash.delete(gone.hash);
    }
  }

  failNext(method: Fault['method'], kind: RpcError['kind'], times = 1): void {
    for (let i = 0; i < times; i++) this.faults.push({ method, error: new RpcError(`injected ${kind}`, kind) });
  }

  private maybeFail(method: Fault['method']): void {
    const i = this.faults.findIndex((f) => f.method === method);
    if (i >= 0) {
      const [f] = this.faults.splice(i, 1);
      throw f!.error;
    }
  }

  async getHeadNumber(): Promise<bigint> {
    this.calls.head++;
    this.maybeFail('head');
    return this.tip.number;
  }

  async getHeader(n: bigint): Promise<Header | null> {
    this.calls.header++;
    this.maybeFail('header');
    const hd = this.headers[Number(n)];
    return hd ? { ...hd } : null;
  }

  async getLogs(from: bigint, to: bigint): Promise<VaultLog[]> {
    this.calls.logs++;
    this.maybeFail('logs');
    let out: VaultLog[] = [];
    for (let n = from; n <= to; n++) {
      const hd = this.headers[Number(n)];
      if (hd) out.push(...(this.logsByHash.get(hd.hash) ?? []).map((l) => ({ ...l })));
    }
    if (this.duplicateLogs) out = [...out, ...out.map((l) => ({ ...l }))];
    if (this.shuffleLogs) out.reverse();
    if (this.corruptNextLogHash && out[0]) {
      out[0].blockHash = h('not-the-header-hash');
      this.corruptNextLogHash = false;
    }
    this.onAfterGetLogs?.();
    return out;
  }
}
