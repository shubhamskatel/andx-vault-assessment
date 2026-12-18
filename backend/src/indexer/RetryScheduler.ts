// Retry scheduling for failed scan ranges, built on the hand-written IndexedMinHeap.
//
// Durability rule (DATA-STRUCTURES.txt): the database row in retry_jobs is the source of truth.
// A failure is persisted BEFORE it is put in the in-memory heap, and the heap is rebuilt from the
// table on restart. The heap only holds scheduling metadata {id, dueMs, priority}; the payload
// (range, attempts, last error) lives in `jobs`, keyed by the same id.
//
// Jobs are removed inside the indexer's commit transaction (deleteCoveredInTx) so "range indexed"
// and "retry no longer needed" become true atomically, then forgotten in memory after COMMIT.
import type pg from 'pg';
import { type Entry, IndexedMinHeap } from '../scheduler/IndexedMinHeap.js';

export interface Namespace {
  chainId: bigint;
  contract: string; // lowercase
}

export interface RetryJob {
  id: string;
  fromBlock: bigint;
  toBlock: bigint;
  attempts: number;
  dueMs: number;
  lastError: string;
}

export interface BackoffOptions {
  baseMs: number;
  capMs: number;
}

/** Bounded exponential backoff with "equal jitter": delay in [d/2, d], d = min(cap, base * 2^(attempt-1)). */
export function backoffMs(attempt: number, opts: BackoffOptions, rng: () => number): number {
  const d = Math.min(opts.capMs, opts.baseMs * 2 ** Math.min(attempt - 1, 30));
  return Math.floor(d / 2 + rng() * (d / 2));
}

export class RetryScheduler {
  private readonly heap = new IndexedMinHeap();
  private readonly jobs = new Map<string, RetryJob>();

  constructor(
    private readonly pool: pg.Pool,
    private readonly ns: Namespace,
    private readonly backoff: BackoffOptions = { baseMs: 500, capMs: 30_000 },
    private readonly now: () => number = Date.now,
    private readonly rng: () => number = Math.random,
  ) {}

  jobId(fromBlock: bigint): string {
    return `scan:${this.ns.chainId}:${this.ns.contract}:${fromBlock}`;
  }

  /** Rebuild the heap from the durable table (call once at startup). */
  async load(): Promise<number> {
    const res = await this.pool.query<{
      id: string; from_block: string; to_block: string; attempts: number; due_at_ms: string; priority: number; last_error: string | null;
    }>(
      `SELECT id, from_block, to_block, attempts, due_at_ms, priority, last_error
         FROM retry_jobs WHERE chain_id = $1 AND contract = $2`,
      [this.ns.chainId.toString(), this.ns.contract],
    );
    for (const r of res.rows) {
      const job: RetryJob = {
        id: r.id,
        fromBlock: BigInt(r.from_block),
        toBlock: BigInt(r.to_block),
        attempts: r.attempts,
        dueMs: Number(r.due_at_ms),
        lastError: r.last_error ?? '',
      };
      this.jobs.set(job.id, job);
      this.heap.upsert({ id: job.id, dueMs: job.dueMs, priority: r.priority });
    }
    return res.rowCount ?? 0;
  }

  /** Persist a failure for the range starting at fromBlock, then schedule it. */
  async recordFailure(fromBlock: bigint, toBlock: bigint, error: string): Promise<RetryJob> {
    const id = this.jobId(fromBlock);
    const attempts = (this.jobs.get(id)?.attempts ?? 0) + 1;
    const dueMs = this.now() + backoffMs(attempts, this.backoff, this.rng);
    const priority = 1;
    // 1) durable first
    await this.pool.query(
      `INSERT INTO retry_jobs (id, chain_id, contract, from_block, to_block, attempts, due_at_ms, priority, last_error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO UPDATE SET to_block = EXCLUDED.to_block, attempts = EXCLUDED.attempts,
         due_at_ms = EXCLUDED.due_at_ms, last_error = EXCLUDED.last_error, updated_at = now()`,
      [id, this.ns.chainId.toString(), this.ns.contract, fromBlock.toString(), toBlock.toString(), attempts, dueMs, priority, error.slice(0, 500)],
    );
    // 2) then in memory
    const job: RetryJob = { id, fromBlock, toBlock, attempts, dueMs, lastError: error };
    this.jobs.set(id, job);
    this.heap.upsert({ id, dueMs, priority });
    return job;
  }

  /** Earliest pending job (scheduling metadata + payload), or null. O(1). */
  peek(): (RetryJob & { entry: Entry }) | null {
    const top = this.heap.peek();
    if (!top) return null;
    return { ...this.jobs.get(top.id)!, entry: top };
  }

  /** Highest attempt count among pending jobs (drives the rpc_unavailable stale flag). */
  maxAttempts(): number {
    let m = 0;
    for (const j of this.jobs.values()) m = Math.max(m, j.attempts);
    return m;
  }

  size(): number {
    return this.heap.size();
  }

  /** Inside the commit transaction: drop jobs whose range start is now covered by the checkpoint. */
  async deleteCoveredInTx(client: pg.PoolClient, upToBlock: bigint): Promise<void> {
    await client.query(`DELETE FROM retry_jobs WHERE chain_id = $1 AND contract = $2 AND from_block <= $3`, [
      this.ns.chainId.toString(),
      this.ns.contract,
      upToBlock.toString(),
    ]);
  }

  /** After COMMIT: forget covered jobs in memory. O(k log n). */
  forgetCovered(upToBlock: bigint): void {
    for (const [id, job] of this.jobs) {
      if (job.fromBlock <= upToBlock) {
        this.jobs.delete(id);
        this.heap.cancel(id);
      }
    }
  }

  /** After a rollback, jobs above the new checkpoint are obsolete: drop them durably and in memory. */
  async discardAbove(block: bigint): Promise<void> {
    await this.pool.query(`DELETE FROM retry_jobs WHERE chain_id = $1 AND contract = $2 AND from_block > $3`, [
      this.ns.chainId.toString(),
      this.ns.contract,
      (block + 1n).toString(),
    ]);
    for (const [id, job] of this.jobs) {
      if (job.fromBlock > block + 1n) {
        this.jobs.delete(id);
        this.heap.cancel(id);
      }
    }
  }
}
