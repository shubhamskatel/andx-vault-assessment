// Chain -> PostgreSQL projection for one vault (namespace = chainId + contract).
//
// One step():
//   1. If a retry is pending and not yet due, wait (the scheduler decides WHEN failed work runs).
//   2. Read head. Fetch headers cp+1..to (bounded batch); verify parent/hash continuity.
//      If the first header does not build on our checkpoint -> reorg handling.
//   3. Fetch logs for the range; every log must carry the hash of the header we fetched for its
//      block; then re-read the last header to make sure the branch did not change mid-scan.
//   4. ONE transaction: lock checkpoint row, verify it is still what we built on, insert headers,
//      insert events (ON CONFLICT DO NOTHING), apply balance/nonce deltas only for rows actually
//      inserted, advance checkpoint, delete covered retry jobs. COMMIT.
//   A failure before COMMIT leaves nothing behind; a crash after COMMIT leaves a consistent state.
//
// Reorgs: walk back at most maxReorgDepth blocks comparing stored hashes with the node. At the
// common ancestor, ONE transaction deletes orphaned blocks/events above it, recomputes the
// affected owners' balances/nonces from the remaining canonical events, and moves the checkpoint
// back. Deeper divergence -> stale = true (deep_reorg) and the indexer stops advancing.
import type pg from 'pg';
import { type ChainSource, type Header, InconsistentResponseError, RpcError, type VaultLog } from '../chain/types.js';
import type { Namespace, RetryScheduler } from './RetryScheduler.js';

export interface IndexerOptions {
  batchSize: number;
  maxReorgDepth: number;
  staleLagBlocks: number;
  /** pending retry attempts at or above this mark the data stale (rpc_unavailable) */
  staleAfterAttempts: number;
  log: (msg: string, extra?: Record<string, unknown>) => void;
  now: () => number;
  /** Test hook: called inside the commit transaction just before COMMIT. */
  beforeCommit?: (range: { from: bigint; to: bigint }) => Promise<void> | void;
}

export type StepResult =
  | { kind: 'idle'; head: bigint }
  | { kind: 'committed'; from: bigint; to: bigint; events: number; head: bigint }
  | { kind: 'rolled_back'; ancestor: bigint; depth: number }
  | { kind: 'deep_reorg' }
  | { kind: 'halted'; reason: string }
  | { kind: 'retry_scheduled'; from: bigint; to: bigint; attempts: number; dueInMs: number; error: string }
  | { kind: 'waiting_retry'; dueInMs: number }
  | { kind: 'conflict' };

interface State {
  blockNumber: bigint;
  blockHash: string;
  deploymentBlock: bigint;
  staleReason: string | null;
}

export class ProjectionInvariantError extends Error {}

const DEFAULTS: IndexerOptions = {
  batchSize: 20,
  maxReorgDepth: 3,
  staleLagBlocks: 5,
  staleAfterAttempts: 3,
  log: () => {},
  now: Date.now,
};

export class Indexer {
  readonly opts: IndexerOptions;
  private readonly nsParams: [string, string];

  constructor(
    private readonly pool: pg.Pool,
    private readonly chain: ChainSource,
    private readonly ns: Namespace,
    private readonly scheduler: RetryScheduler,
    opts: Partial<IndexerOptions> = {},
  ) {
    this.opts = { ...DEFAULTS, ...opts };
    this.nsParams = [ns.chainId.toString(), ns.contract];
  }

  /**
   * Create the checkpoint row on first start: checkpoint = deploymentBlock - 1, with that block's
   * header stored so reorg detection has an anchor. Idempotent. Also rebuilds the retry heap.
   */
  async init(deploymentBlock: bigint): Promise<void> {
    const startBlock = deploymentBlock > 0n ? deploymentBlock - 1n : 0n;
    const existing = await this.pool.query('SELECT 1 FROM indexer_state WHERE chain_id = $1 AND contract = $2', this.nsParams);
    if (!existing.rowCount) {
      const h = await this.chain.getHeader(startBlock);
      if (!h) throw new Error(`start block ${startBlock} not found on chain`);
      const c = await this.pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO indexer_state (chain_id, contract, deployment_block, block_number, block_hash)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
          [...this.nsParams, deploymentBlock.toString(), startBlock.toString(), h.hash],
        );
        await c.query(
          `INSERT INTO blocks (chain_id, contract, number, hash, parent_hash) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
          [...this.nsParams, startBlock.toString(), h.hash, h.parentHash],
        );
        await c.query('COMMIT');
      } catch (e) {
        await c.query('ROLLBACK');
        throw e;
      } finally {
        c.release();
      }
      this.opts.log('checkpoint initialised', { block: startBlock.toString(), hash: h.hash });
    }
    const loaded = await this.scheduler.load();
    if (loaded) this.opts.log('retry jobs restored from database', { count: loaded });
  }

  async step(): Promise<StepResult> {
    const st = await this.loadState();
    if (st.staleReason === 'projection_mismatch') return { kind: 'halted', reason: st.staleReason };

    const pending = this.scheduler.peek();
    if (pending) {
      const wait = pending.dueMs - this.opts.now();
      if (wait > 0) return { kind: 'waiting_retry', dueInMs: wait };
    }

    const from = st.blockNumber + 1n;
    let to = from;
    let head: bigint;
    try {
      head = await this.chain.getHeadNumber();
      to = head < from ? from : min(head, st.blockNumber + BigInt(this.opts.batchSize));
      const result = await this.advance(st, head, from, to);
      if (result.kind === 'committed' || result.kind === 'idle') await this.heartbeat(result.head, st);
      return result;
    } catch (err) {
      if (err instanceof RpcError || err instanceof InconsistentResponseError) {
        const job = await this.scheduler.recordFailure(from, to, `${err.constructor.name}: ${err.message}`);
        const dueInMs = job.dueMs - this.opts.now();
        this.opts.log('scan failed; retry scheduled', {
          from: from.toString(), to: to.toString(), attempts: job.attempts, dueInMs, error: job.lastError,
        });
        await this.heartbeat(null, st);
        return { kind: 'retry_scheduled', from, to, attempts: job.attempts, dueInMs, error: job.lastError };
      }
      if (err instanceof ProjectionInvariantError) {
        this.opts.log('PROJECTION INVARIANT VIOLATED; halting', { error: err.message });
        await this.setStale('projection_mismatch');
        return { kind: 'halted', reason: 'projection_mismatch' };
      }
      throw err;
    }
  }

  // ------------------------------------------------------------------ scanning

  private async advance(st: State, head: bigint, from: bigint, to: bigint): Promise<StepResult> {
    if (head <= st.blockNumber) {
      // No new block. Still verify our tip is canonical (same-height replacement, or chain got shorter).
      const tip = await this.chain.getHeader(st.blockNumber);
      if (!tip || tip.hash !== st.blockHash) return this.handleReorg(st);
      if (st.staleReason === 'deep_reorg') {
        // The node's branch matches our checkpoint again (e.g. the divergent branch was abandoned).
        await this.setStale(null);
        st.staleReason = null;
        this.opts.log('deep reorg condition cleared: checkpoint is canonical again');
      }
      return { kind: 'idle', head };
    }

    const headers = await Promise.all(range(from, to).map((n) => this.chain.getHeader(n)));
    for (const [i, h] of headers.entries()) {
      if (!h || h.number !== from + BigInt(i)) throw new InconsistentResponseError(`missing/mismatched header at ${from + BigInt(i)}`);
    }
    const hs = headers as Header[];
    if (hs[0]!.parentHash !== st.blockHash) return this.handleReorg(st);
    for (let i = 1; i < hs.length; i++) {
      if (hs[i]!.parentHash !== hs[i - 1]!.hash) throw new InconsistentResponseError(`broken parent link at ${hs[i]!.number}`);
    }

    const raw = await this.chain.getLogs(from, to);
    const byKey = new Map<string, VaultLog>();
    for (const l of raw) {
      if (l.removed) throw new InconsistentResponseError(`removed log in response at block ${l.blockNumber}`);
      if (l.blockNumber < from || l.blockNumber > to) throw new InconsistentResponseError(`log outside requested range: ${l.blockNumber}`);
      const expected = hs[Number(l.blockNumber - from)]!.hash;
      if (l.blockHash !== expected) {
        throw new InconsistentResponseError(`log blockHash ${l.blockHash} != header ${expected} at ${l.blockNumber}`);
      }
      byKey.set(`${l.blockHash}:${l.txHash}:${l.logIndex}`, l); // duplicate deliveries collapse here
    }
    const logs = [...byKey.values()].sort(
      (a, b) => cmpBig(a.blockNumber, b.blockNumber) || a.txIndex - b.txIndex || a.logIndex - b.logIndex,
    );

    // The branch must not have changed while we were reading logs.
    const recheck = await this.chain.getHeader(to);
    if (!recheck || recheck.hash !== hs[hs.length - 1]!.hash) {
      throw new InconsistentResponseError(`block ${to} changed during scan`);
    }

    return this.commit(st, hs, logs, head);
  }

  private async commit(st: State, hs: Header[], logs: VaultLog[], head: bigint): Promise<StepResult> {
    const from = hs[0]!.number;
    const to = hs[hs.length - 1]!.number;
    const c = await this.pool.connect();
    let inserted = 0;
    try {
      await c.query('BEGIN');
      // Row lock: serialises with any other writer (there should be none: advisory lock) and
      // with rollback; and proves we are still building on the checkpoint we read.
      const cur = await c.query<{ block_number: string; block_hash: string }>(
        'SELECT block_number, block_hash FROM indexer_state WHERE chain_id = $1 AND contract = $2 FOR UPDATE',
        this.nsParams,
      );
      const row = cur.rows[0];
      if (!row || BigInt(row.block_number) !== st.blockNumber || row.block_hash !== st.blockHash) {
        await c.query('ROLLBACK');
        this.opts.log('checkpoint moved under us; not committing', { expected: st.blockNumber.toString() });
        return { kind: 'conflict' };
      }

      await c.query(
        `INSERT INTO blocks (chain_id, contract, number, hash, parent_hash)
         SELECT $1, $2, n, h, p FROM unnest($3::bigint[], $4::text[], $5::text[]) AS t(n, h, p)`,
        [...this.nsParams, hs.map((h) => h.number.toString()), hs.map((h) => h.hash), hs.map((h) => h.parentHash)],
      );

      for (const l of logs) {
        const ins = await c.query(
          `INSERT INTO events (chain_id, contract, block_number, block_hash, tx_hash, tx_index, log_index,
                               kind, owner, recipient, amount_wei, nonce)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           ON CONFLICT (chain_id, contract, block_hash, tx_hash, log_index) DO NOTHING
           RETURNING id`,
          [
            ...this.nsParams, l.blockNumber.toString(), l.blockHash, l.txHash, l.txIndex, l.logIndex,
            l.kind, l.owner, l.recipient, l.amount.toString(), l.nonce?.toString() ?? null,
          ],
        );
        if (!ins.rowCount) continue; // replayed delivery: no effect
        inserted++;
        await this.applyDelta(c, l);
      }

      const lag = head - to;
      const reason = this.healthReason(lag, null);
      await c.query(
        `UPDATE indexer_state SET block_number = $3, block_hash = $4, chain_head = $5, stale = $6, stale_reason = $7,
                updated_at = now(), heartbeat_at = now()
          WHERE chain_id = $1 AND contract = $2`,
        [...this.nsParams, to.toString(), hs[hs.length - 1]!.hash, head.toString(), reason !== null, reason],
      );
      await this.scheduler.deleteCoveredInTx(c, to);
      await this.opts.beforeCommit?.({ from, to });
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    this.scheduler.forgetCovered(to);
    this.opts.log('committed', {
      from: from.toString(), to: to.toString(), events: inserted, head: head.toString(), lag: (head - to).toString(),
    });
    return { kind: 'committed', from, to, events: inserted, head };
  }

  /** Apply one newly inserted canonical event to the projection, with consistency checks. */
  private async applyDelta(c: pg.PoolClient, l: VaultLog): Promise<void> {
    if (l.kind === 'deposit') {
      await c.query(
        `INSERT INTO accounts (chain_id, contract, address, balance_wei, nonce) VALUES ($1, $2, $3, $4, 0)
         ON CONFLICT (chain_id, contract, address) DO UPDATE SET balance_wei = accounts.balance_wei + EXCLUDED.balance_wei`,
        [...this.nsParams, l.owner, l.amount.toString()],
      );
      return;
    }
    // A canonical Withdrawn event must use exactly the owner's current nonce and be covered by the
    // projected balance. If not, the projection disagrees with the chain: halt rather than guess.
    const upd = await c.query(
      `UPDATE accounts SET balance_wei = balance_wei - $4, nonce = nonce + 1
        WHERE chain_id = $1 AND contract = $2 AND address = $3 AND balance_wei >= $4 AND nonce = $5`,
      [...this.nsParams, l.owner, l.amount.toString(), l.nonce!.toString()],
    );
    if (upd.rowCount !== 1) {
      throw new ProjectionInvariantError(
        `withdrawal ${l.txHash}:${l.logIndex} (owner ${l.owner}, nonce ${l.nonce}, amount ${l.amount}) does not match projection`,
      );
    }
  }

  // ------------------------------------------------------------------ reorgs

  private async handleReorg(st: State): Promise<StepResult> {
    const floor = max(st.deploymentBlock > 0n ? st.deploymentBlock - 1n : 0n, st.blockNumber - BigInt(this.opts.maxReorgDepth));
    let ancestor: Header | null = null;
    for (let n = st.blockNumber; n >= floor; n--) {
      const stored = await this.pool.query<{ hash: string }>(
        'SELECT hash FROM blocks WHERE chain_id = $1 AND contract = $2 AND number = $3',
        [...this.nsParams, n.toString()],
      );
      const remote = await this.chain.getHeader(n);
      if (remote && stored.rows[0]?.hash === remote.hash) {
        ancestor = remote;
        break;
      }
    }
    if (!ancestor) {
      this.opts.log('DEEP REORG: no common ancestor within bound; marking stale and not advancing', {
        checkpoint: st.blockNumber.toString(), maxDepth: this.opts.maxReorgDepth,
      });
      await this.setStale('deep_reorg');
      return { kind: 'deep_reorg' };
    }
    const depth = Number(st.blockNumber - ancestor.number);
    if (depth === 0) return { kind: 'idle', head: st.blockNumber };

    const c = await this.pool.connect();
    let affected: string[] = [];
    try {
      await c.query('BEGIN');
      const cur = await c.query<{ block_number: string; block_hash: string }>(
        'SELECT block_number, block_hash FROM indexer_state WHERE chain_id = $1 AND contract = $2 FOR UPDATE',
        this.nsParams,
      );
      if (BigInt(cur.rows[0]!.block_number) !== st.blockNumber || cur.rows[0]!.block_hash !== st.blockHash) {
        await c.query('ROLLBACK');
        return { kind: 'conflict' };
      }
      const a = ancestor.number.toString();
      const owners = await c.query<{ owner: string }>(
        'SELECT DISTINCT owner FROM events WHERE chain_id = $1 AND contract = $2 AND block_number > $3',
        [...this.nsParams, a],
      );
      affected = owners.rows.map((r) => r.owner);
      await c.query('DELETE FROM events WHERE chain_id = $1 AND contract = $2 AND block_number > $3', [...this.nsParams, a]);
      await c.query('DELETE FROM blocks WHERE chain_id = $1 AND contract = $2 AND number > $3', [...this.nsParams, a]);
      // Recompute (not reverse) each affected owner from the canonical events that remain.
      await c.query(
        `INSERT INTO accounts (chain_id, contract, address, balance_wei, nonce)
         SELECT $1, $2, o.owner,
                COALESCE(SUM(CASE WHEN e.kind = 'deposit' THEN e.amount_wei ELSE -e.amount_wei END), 0),
                COUNT(e.id) FILTER (WHERE e.kind = 'withdrawal')
           FROM unnest($3::text[]) AS o(owner)
           LEFT JOIN events e ON e.chain_id = $1 AND e.contract = $2 AND e.owner = o.owner
          GROUP BY o.owner
         ON CONFLICT (chain_id, contract, address)
         DO UPDATE SET balance_wei = EXCLUDED.balance_wei, nonce = EXCLUDED.nonce`,
        [...this.nsParams, affected],
      );
      await c.query(
        `UPDATE indexer_state SET block_number = $3, block_hash = $4, updated_at = now(), stale = false, stale_reason = NULL
          WHERE chain_id = $1 AND contract = $2`,
        [...this.nsParams, a, ancestor.hash],
      );
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    await this.scheduler.discardAbove(ancestor.number);
    this.opts.log('REORG rolled back', {
      from: st.blockNumber.toString(), ancestor: ancestor.number.toString(), depth, affectedOwners: affected.length,
    });
    return { kind: 'rolled_back', ancestor: ancestor.number, depth };
  }

  // ------------------------------------------------------------------ state / health

  private async loadState(): Promise<State> {
    const r = await this.pool.query<{ block_number: string; block_hash: string; deployment_block: string; stale_reason: string | null }>(
      'SELECT block_number, block_hash, deployment_block, stale_reason FROM indexer_state WHERE chain_id = $1 AND contract = $2',
      this.nsParams,
    );
    const row = r.rows[0];
    if (!row) throw new Error('indexer not initialised');
    return {
      blockNumber: BigInt(row.block_number),
      blockHash: row.block_hash,
      deploymentBlock: BigInt(row.deployment_block),
      staleReason: row.stale_reason,
    };
  }

  private healthReason(lag: bigint | null, current: string | null): string | null {
    if (current === 'deep_reorg' || current === 'projection_mismatch') return current;
    if (this.scheduler.maxAttempts() >= this.opts.staleAfterAttempts) return 'rpc_unavailable';
    if (lag !== null && lag > BigInt(this.opts.staleLagBlocks)) return 'lagging';
    return null;
  }

  /** Record observed head and liveness; never touches the checkpoint. */
  private async heartbeat(head: bigint | null, st: State): Promise<void> {
    const lag = head === null ? null : head - st.blockNumber;
    const reason = this.healthReason(lag, st.staleReason);
    await this.pool.query(
      `UPDATE indexer_state SET chain_head = COALESCE($3, chain_head), heartbeat_at = now(),
              stale = $4, stale_reason = $5
        WHERE chain_id = $1 AND contract = $2
          AND (stale_reason IS DISTINCT FROM 'deep_reorg' OR $5 = 'deep_reorg')`,
      [...this.nsParams, head?.toString() ?? null, reason !== null, reason],
    );
  }

  private async setStale(reason: string | null): Promise<void> {
    await this.pool.query(
      'UPDATE indexer_state SET stale = $3, stale_reason = $4, heartbeat_at = now() WHERE chain_id = $1 AND contract = $2',
      [...this.nsParams, reason !== null, reason],
    );
  }
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const cmpBig = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);
function range(from: bigint, to: bigint): bigint[] {
  const out: bigint[] = [];
  for (let n = from; n <= to; n++) out.push(n);
  return out;
}
