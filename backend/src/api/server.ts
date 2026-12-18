// Read API. Every response is derived from the database projection (never per-request RPC).
// All reads that combine several rows run in one REPEATABLE READ READ ONLY transaction, so a
// response is one consistent snapshot even while the indexer commits or rolls back concurrently.
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import type pg from 'pg';
import { getAddress } from 'viem';
import { migrationsCurrent } from '../db/migrate.js';
import type { Namespace } from '../indexer/RetryScheduler.js';
import { CursorError, decodeCursor, encodeCursor } from './cursor.js';

export interface ServerDeps {
  pool: pg.Pool;
  /** Which vault this API serves; null until a deployment exists. */
  namespace: () => Promise<Namespace | null>;
  cursorSecret: string;
  datasetKind: 'chain' | 'synthetic';
  staleLagBlocks?: number;
  /** Indexer heartbeat older than this marks data stale (chain dataset only). */
  heartbeatStaleMs?: number;
  rateLimitMax?: number;
  logLevel?: string;
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const LIMIT_RE = /^[1-9][0-9]{0,2}$/;

function err(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ code, message });
}

interface StateRow {
  block_number: string;
  block_hash: string;
  chain_head: string | null;
  stale: boolean;
  stale_reason: string | null;
  heartbeat_age_ms: number;
}

async function readOnlySnapshot<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const staleLag = BigInt(deps.staleLagBlocks ?? 5);
  const heartbeatStaleMs = deps.heartbeatStaleMs ?? 15_000;
  const app = Fastify({
    logger: { level: deps.logLevel ?? process.env.LOG_LEVEL ?? 'info' },
    bodyLimit: 1024, // read-only API
    routerOptions: { maxParamLength: 100 },
  });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'no-store');
  });

  void app.register(rateLimit, {
    global: true,
    max: deps.rateLimitMax ?? 600,
    timeWindow: '1 minute',
    errorResponseBuilder: (_req, ctx) => ({
      statusCode: 429,
      code: 'RATE_LIMITED',
      message: `rate limit exceeded; retry in ${Math.ceil(ctx.ttl / 1000)}s`,
    }),
  });

  app.setNotFoundHandler((_req, reply) => err(reply, 404, 'NOT_FOUND', 'no such route'));
  app.setErrorHandler((e: { statusCode?: number; code?: string; message: string }, req, reply) => {
    if (e.statusCode === 429) return reply.code(429).send({ code: 'RATE_LIMITED', message: e.message });
    if (e.statusCode && e.statusCode < 500) return err(reply, e.statusCode, 'BAD_REQUEST', e.message);
    req.log.error({ err: e }, 'request failed');
    return err(reply, 503, 'UNAVAILABLE', 'temporarily unavailable');
  });

  function staleness(s: StateRow): { stale: boolean; reason: string | null; lag: string | null } {
    const lag = s.chain_head === null ? null : BigInt(s.chain_head) - BigInt(s.block_number);
    let reason = s.stale ? (s.stale_reason ?? 'stale') : null;
    if (!reason && lag !== null && lag > staleLag) reason = 'lagging';
    if (!reason && deps.datasetKind === 'chain' && s.heartbeat_age_ms > heartbeatStaleMs) reason = 'indexer_not_reporting';
    return { stale: reason !== null, reason, lag: lag?.toString() ?? null };
  }

  async function readState(c: pg.PoolClient | pg.Pool, ns: Namespace): Promise<StateRow | null> {
    const r = await c.query<StateRow>(
      `SELECT block_number, block_hash, chain_head, stale, stale_reason,
              (EXTRACT(EPOCH FROM (clock_timestamp() - heartbeat_at)) * 1000)::float8 AS heartbeat_age_ms
         FROM indexer_state WHERE chain_id = $1 AND contract = $2`,
      [ns.chainId.toString(), ns.contract],
    );
    return r.rows[0] ?? null;
  }

  // Routes are registered inside a plugin that loads AFTER @fastify/rate-limit, so the limiter's
  // onRoute hook applies to them (routes added before the plugin loads are silently unlimited).
  void app.register(async (app) => {
    // ------------------------------------------------------------------ /health
    // 503 until the DB is reachable and every migration is applied. Once serving, 200 with an
    // explicit dataHealthy flag + reason (stale / lagging / not indexed yet), so orchestration can
    // tell "process ready" from "data trustworthy".
    app.get('/health', { config: { rateLimit: false } }, async (_req, reply) => {
      const body: Record<string, unknown> = { dataset: deps.datasetKind };
      try {
        await deps.pool.query('SELECT 1');
        body.database = 'ok';
        const current = await migrationsCurrent(deps.pool);
        body.migrations = current ? 'current' : 'pending';
        if (!current) return reply.code(503).send({ ready: false, dataHealthy: false, ...body });
      } catch (e) {
        return reply.code(503).send({ ready: false, dataHealthy: false, database: 'unreachable', error: (e as Error).message });
      }
      const ns = await deps.namespace();
      if (!ns) return reply.send({ ready: true, dataHealthy: false, indexer: { status: 'no_deployment' }, ...body });
      const s = await readState(deps.pool, ns);
      if (!s) return reply.send({ ready: true, dataHealthy: false, indexer: { status: 'not_started' }, ...body });
      const st = staleness(s);
      return reply.send({
        ready: true,
        dataHealthy: !st.stale,
        ...body,
        indexer: {
          status: st.stale ? 'stale' : 'ok',
          reason: st.reason,
          chainId: ns.chainId.toString(),
          contract: getAddress(ns.contract),
          indexedBlock: s.block_number,
          indexedHash: s.block_hash,
          chainHead: s.chain_head,
          lagBlocks: st.lag,
          heartbeatAgeMs: Math.round(s.heartbeat_age_ms),
        },
      });
    });

    // ------------------------------------------------------------------ account
    app.get<{ Params: { address: string } }>('/v1/accounts/:address', async (req, reply) => {
      if (!ADDRESS_RE.test(req.params.address)) return err(reply, 400, 'INVALID_ADDRESS', 'address must be 0x + 40 hex chars');
      const address = req.params.address.toLowerCase();
      const ns = await deps.namespace();
      if (!ns) return err(reply, 503, 'NOT_INDEXED', 'no vault deployment indexed yet');

      const out = await readOnlySnapshot(deps.pool, async (c) => {
        const s = await readState(c, ns);
        if (!s) return null;
        const a = await c.query<{ balance_wei: string; nonce: string }>(
          'SELECT balance_wei, nonce FROM accounts WHERE chain_id = $1 AND contract = $2 AND address = $3',
          [ns.chainId.toString(), ns.contract, address],
        );
        return { s, a: a.rows[0] };
      });
      if (!out) return err(reply, 503, 'NOT_INDEXED', 'indexer has not started');
      const st = staleness(out.s);
      return reply.send({
        address: getAddress(address),
        balanceWei: out.a?.balance_wei ?? '0',
        nonce: out.a?.nonce ?? '0',
        indexedBlock: out.s.block_number,
        indexedHash: out.s.block_hash,
        chainHead: out.s.chain_head,
        stale: st.stale,
        staleReason: st.reason,
      });
    });

    // ------------------------------------------------------------------ history
    app.get<{ Params: { address: string }; Querystring: { limit?: string; cursor?: string } }>(
      '/v1/accounts/:address/history',
      async (req, reply) => {
        if (!ADDRESS_RE.test(req.params.address)) return err(reply, 400, 'INVALID_ADDRESS', 'address must be 0x + 40 hex chars');
        const address = req.params.address.toLowerCase();
        const q = req.query;
        if (q.limit !== undefined && (typeof q.limit !== 'string' || !LIMIT_RE.test(q.limit) || Number(q.limit) > 100)) {
          return err(reply, 400, 'INVALID_LIMIT', 'limit must be an integer 1..100');
        }
        const limit = q.limit === undefined ? 50 : Number(q.limit);
        if (q.cursor !== undefined && typeof q.cursor !== 'string') return err(reply, 400, 'INVALID_CURSOR', 'cursor must be a string');
        const ns = await deps.namespace();
        if (!ns) return err(reply, 503, 'NOT_INDEXED', 'no vault deployment indexed yet');

        let cur = null;
        if (q.cursor !== undefined) {
          try {
            cur = decodeCursor(q.cursor, deps.cursorSecret);
          } catch (e) {
            return err(reply, 400, 'INVALID_CURSOR', (e as CursorError).message);
          }
          if (cur.a !== address || cur.c !== ns.chainId.toString() || cur.k !== ns.contract) {
            return err(reply, 400, 'CURSOR_SCOPE', 'cursor belongs to a different account or vault');
          }
        }

        const result = await readOnlySnapshot(deps.pool, async (c) => {
          let snapBlock: string;
          let snapHash: string;
          if (cur) {
            // The snapshot is still valid only if its block is still canonical in our projection.
            const b = await c.query<{ hash: string }>(
              'SELECT hash FROM blocks WHERE chain_id = $1 AND contract = $2 AND number = $3',
              [ns.chainId.toString(), ns.contract, cur.sb],
            );
            if (b.rows[0]?.hash !== cur.sh) return 'reorg' as const;
            snapBlock = cur.sb;
            snapHash = cur.sh;
          } else {
            const s = await readState(c, ns);
            if (!s) return 'not_indexed' as const;
            snapBlock = s.block_number;
            snapHash = s.block_hash;
          }
          const params: unknown[] = [ns.chainId.toString(), ns.contract, address, snapBlock, limit + 1];
          let boundary = '';
          if (cur) {
            params.push(cur.b, cur.t, cur.l);
            boundary = 'AND (block_number, tx_index, log_index) < ($6::bigint, $7::int, $8::int)';
          }
          const rows = await c.query<{
            block_number: string; block_hash: string; tx_hash: string; tx_index: number; log_index: number;
            kind: string; owner: string; recipient: string | null; amount_wei: string; nonce: string | null;
          }>(
            `SELECT block_number, block_hash, tx_hash, tx_index, log_index, kind, owner, recipient, amount_wei, nonce
               FROM events
              WHERE chain_id = $1 AND contract = $2 AND owner = $3 AND block_number <= $4 ${boundary}
              ORDER BY block_number DESC, tx_index DESC, log_index DESC
              LIMIT $5`,
            params,
          );
          return { snapBlock, snapHash, rows: rows.rows };
        });

        if (result === 'reorg') {
          return err(reply, 409, 'CURSOR_REORG', 'the snapshot this cursor belongs to is no longer canonical; restart pagination');
        }
        if (result === 'not_indexed') return err(reply, 503, 'NOT_INDEXED', 'indexer has not started');

        const page = result.rows.slice(0, limit);
        const last = page[page.length - 1];
        const nextCursor =
          result.rows.length > limit && last
            ? encodeCursor(
                {
                  v: 1, c: ns.chainId.toString(), k: ns.contract, a: address,
                  sb: result.snapBlock, sh: result.snapHash, b: last.block_number, t: last.tx_index, l: last.log_index,
                },
                deps.cursorSecret,
              )
            : null;
        return reply.send({
          items: page.map((r) => ({
            id: `${r.block_hash}:${r.tx_hash}:${r.log_index}`,
            kind: r.kind,
            owner: getAddress(r.owner),
            recipient: r.recipient ? getAddress(r.recipient) : null,
            amountWei: r.amount_wei,
            nonce: r.nonce,
            blockNumber: r.block_number,
            blockHash: r.block_hash,
            transactionHash: r.tx_hash,
            transactionIndex: r.tx_index,
            logIndex: r.log_index,
          })),
          nextCursor,
          indexedBlock: result.snapBlock,
          indexedHash: result.snapHash,
        });
      },
    );
  });

  return app;
}
