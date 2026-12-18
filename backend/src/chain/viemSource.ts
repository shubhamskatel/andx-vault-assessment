import {
  BlockNotFoundError,
  createPublicClient,
  HttpRequestError,
  http,
  parseAbiItem,
  TimeoutError,
  type PublicClient,
} from 'viem';
import { type ChainSource, type Header, RpcError, type VaultLog } from './types.js';

export const DEPOSITED = parseAbiItem('event Deposited(address indexed owner, uint256 amount)');
export const WITHDRAWN = parseAbiItem(
  'event Withdrawn(address indexed owner, address indexed recipient, uint256 amount, uint256 nonce)',
);

function classify(err: unknown): RpcError {
  if (err instanceof RpcError) return err;
  const msg = err instanceof Error ? err.message.split('\n')[0]! : String(err);
  if (err instanceof TimeoutError) return new RpcError(msg, 'timeout');
  if (err instanceof HttpRequestError) {
    if (err.status === 429) return new RpcError(msg, 'rate_limited');
    return new RpcError(msg, 'unavailable');
  }
  if (/fetch failed|ECONNREFUSED|ECONNRESET|socket/i.test(msg)) return new RpcError(msg, 'unavailable');
  return new RpcError(msg, 'other');
}

/**
 * viem-backed ChainSource. viem's own retries are disabled (retryCount 0): retry policy belongs to
 * the indexer's scheduler so it is bounded, persisted and visible in logs.
 */
export class ViemChainSource implements ChainSource {
  private readonly client: PublicClient;

  constructor(
    rpcUrl: string,
    private readonly contract: `0x${string}`,
    timeoutMs = 5_000,
  ) {
    this.client = createPublicClient({ transport: http(rpcUrl, { timeout: timeoutMs, retryCount: 0 }) });
  }

  async getHeadNumber(): Promise<bigint> {
    try {
      return await this.client.getBlockNumber({ cacheTime: 0 });
    } catch (err) {
      throw classify(err);
    }
  }

  async getHeader(n: bigint): Promise<Header | null> {
    try {
      const b = await this.client.getBlock({ blockNumber: n });
      return { number: b.number, hash: b.hash.toLowerCase(), parentHash: b.parentHash.toLowerCase() };
    } catch (err) {
      if (err instanceof BlockNotFoundError) return null;
      throw classify(err);
    }
  }

  async getLogs(from: bigint, to: bigint): Promise<VaultLog[]> {
    let logs;
    try {
      logs = await this.client.getLogs({
        address: this.contract,
        events: [DEPOSITED, WITHDRAWN],
        fromBlock: from,
        toBlock: to,
        strict: true,
      });
    } catch (err) {
      throw classify(err);
    }
    return logs.map((l): VaultLog => {
      const base = {
        blockNumber: l.blockNumber,
        blockHash: l.blockHash.toLowerCase(),
        txHash: l.transactionHash.toLowerCase(),
        txIndex: l.transactionIndex,
        logIndex: l.logIndex,
        removed: l.removed,
      };
      if (l.eventName === 'Deposited') {
        return { ...base, kind: 'deposit', owner: l.args.owner.toLowerCase(), recipient: null, amount: l.args.amount, nonce: null };
      }
      return {
        ...base,
        kind: 'withdrawal',
        owner: l.args.owner.toLowerCase(),
        recipient: l.args.recipient.toLowerCase(),
        amount: l.args.amount,
        nonce: l.args.nonce,
      };
    });
  }
}
