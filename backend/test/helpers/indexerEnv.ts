import type pg from 'pg';
import { buildServer } from '../../src/api/server.js';
import type { ChainSource } from '../../src/chain/types.js';
import { migrate } from '../../src/db/migrate.js';
import { Indexer, type IndexerOptions, type StepResult } from '../../src/indexer/Indexer.js';
import { type Namespace, RetryScheduler } from '../../src/indexer/RetryScheduler.js';
import { freshDatabase } from './db.js';
import { addr } from './fakeChain.js';

export const CURSOR_SECRET = 'test-only-cursor-secret';

export interface Env {
  pool: pg.Pool;
  drop: () => Promise<void>;
  ns: Namespace;
  clock: { t: number };
  logs: { msg: string; extra?: Record<string, unknown> }[];
  makeIndexer: (opts?: Partial<IndexerOptions>) => Promise<{ indexer: Indexer; scheduler: RetryScheduler }>;
  api: (opts?: { rateLimitMax?: number }) => ReturnType<typeof buildServer>;
}

export async function createEnv(label: string, chain: ChainSource, deploymentBlock: bigint, contract?: string): Promise<Env> {
  const { pool, drop } = await freshDatabase(label);
  await migrate(pool, undefined, () => {});
  const ns: Namespace = { chainId: 31337n, contract: (contract ?? addr('vault')).toLowerCase() };
  const clock = { t: 1_000_000 };
  const logs: Env['logs'] = [];
  return {
    pool,
    drop,
    ns,
    clock,
    logs,
    // A new Indexer + RetryScheduler over the same database == a restarted indexer process.
    makeIndexer: async (opts = {}) => {
      const scheduler = new RetryScheduler(pool, ns, { baseMs: 1000, capMs: 8000 }, () => clock.t, () => 0.5);
      const indexer = new Indexer(pool, chain, ns, scheduler, {
        batchSize: 5,
        now: () => clock.t,
        log: (msg, extra) => logs.push({ msg, extra }),
        ...opts,
      });
      await indexer.init(deploymentBlock);
      return { indexer, scheduler };
    },
    api: (opts = {}) =>
      buildServer({
        pool,
        namespace: async () => ns,
        cursorSecret: CURSOR_SECRET,
        datasetKind: 'synthetic', // no wall-clock heartbeat staleness in tests
        rateLimitMax: opts.rateLimitMax ?? 100_000,
        logLevel: 'silent',
      }),
  };
}

export async function runUntilIdle(indexer: Indexer, max = 100): Promise<StepResult[]> {
  const out: StepResult[] = [];
  for (let i = 0; i < max; i++) {
    const r = await indexer.step();
    out.push(r);
    if (r.kind === 'idle' || r.kind === 'deep_reorg' || r.kind === 'halted' || r.kind === 'waiting_retry') return out;
  }
  throw new Error(`indexer did not settle in ${max} steps: ${JSON.stringify(out.slice(-3), (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
}

export interface Projection {
  balances: Record<string, string>;
  nonces: Record<string, string>;
  liability: string;
  eventCount: number;
  checkpoint: { block: string; hash: string; stale: boolean; reason: string | null };
}

export async function projection(pool: pg.Pool, ns: Namespace): Promise<Projection> {
  const p = [ns.chainId.toString(), ns.contract];
  const a = await pool.query<{ address: string; balance_wei: string; nonce: string }>(
    'SELECT address, balance_wei, nonce FROM accounts WHERE chain_id = $1 AND contract = $2',
    p,
  );
  const sum = await pool.query<{ s: string }>(
    'SELECT COALESCE(SUM(balance_wei), 0)::text AS s FROM accounts WHERE chain_id = $1 AND contract = $2',
    p,
  );
  const ev = await pool.query<{ n: string }>('SELECT COUNT(*)::text AS n FROM events WHERE chain_id = $1 AND contract = $2', p);
  const st = await pool.query<{ block_number: string; block_hash: string; stale: boolean; stale_reason: string | null }>(
    'SELECT block_number, block_hash, stale, stale_reason FROM indexer_state WHERE chain_id = $1 AND contract = $2',
    p,
  );
  const balances: Record<string, string> = {};
  const nonces: Record<string, string> = {};
  for (const r of a.rows) {
    balances[r.address] = r.balance_wei;
    nonces[r.address] = r.nonce;
  }
  const s = st.rows[0]!;
  return {
    balances,
    nonces,
    liability: sum.rows[0]!.s,
    eventCount: Number(ev.rows[0]!.n),
    checkpoint: { block: s.block_number, hash: s.block_hash, stale: s.stale, reason: s.stale_reason },
  };
}
