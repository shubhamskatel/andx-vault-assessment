import Fastify, { type FastifyInstance } from 'fastify';
import type pg from 'pg';
import { migrationsCurrent } from '../db/migrate.js';

export interface ServerDeps {
  pool: pg.Pool;
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? 'info' },
    // Reject oversized bodies/URLs early; the API is read-only.
    bodyLimit: 1024,
    routerOptions: { maxParamLength: 100 },
  });

  // Readiness: never claim ready before the database is reachable and every migration is applied.
  // The indexer section is filled in when the projection lands (Phase 3).
  app.get('/health', async (_req, reply) => {
    const checks: Record<string, unknown> = {};
    let ready = true;
    try {
      await deps.pool.query('SELECT 1');
      checks.database = 'ok';
      const current = await migrationsCurrent(deps.pool);
      checks.migrations = current ? 'current' : 'pending';
      if (!current) ready = false;
    } catch (err) {
      checks.database = 'unreachable';
      checks.error = (err as Error).message;
      ready = false;
    }
    checks.indexer = { status: 'not_implemented' };
    return reply.code(ready ? 200 : 503).send({ ready, ...checks });
  });

  return app;
}
