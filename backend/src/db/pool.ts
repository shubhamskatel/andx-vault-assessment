import pg from 'pg';
import { config } from '../config.js';

// NUMERIC (amounts, nonces) and INT8 come back from pg as strings by default.
// We keep it that way on purpose: money never passes through a JS Number.

export function createPool(opts: { max?: number; applicationName: string }): pg.Pool {
  return new pg.Pool({
    connectionString: config.databaseUrl(),
    max: opts.max ?? config.dbPoolMax(),
    application_name: opts.applicationName,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    // Bound every statement so a slow query cannot hold a pooled connection forever.
    statement_timeout: 5_000,
  });
}
