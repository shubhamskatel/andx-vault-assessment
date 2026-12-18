// Minimal forward-only SQL migration runner.
// - Files in migrations/ named NNN_description.sql, applied in order.
// - Each file runs in its own transaction together with its schema_migrations row,
//   so a migration is either fully applied and recorded, or not at all.
// - A transaction-scoped advisory lock serialises concurrent runners.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { createPool } from './pool.js';

const MIGRATION_LOCK_KEY = 0x414e4458_0001n; // "ANDX" + 1

export const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');

export async function listMigrations(dir = migrationsDir): Promise<string[]> {
  const files = await readdir(dir);
  return files.filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort();
}

export async function migrate(pool: pg.Pool, dir = migrationsDir, log = console.error): Promise<string[]> {
  const applied: string[] = [];
  const client = await pool.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    for (const name of await listMigrations(dir)) {
      await client.query('BEGIN');
      try {
        await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY.toString()]);
        const done = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
        if (done.rowCount) {
          await client.query('COMMIT');
          continue;
        }
        const sql = await readFile(path.join(dir, name), 'utf8');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
        await client.query('COMMIT');
        applied.push(name);
        log(JSON.stringify({ msg: 'migration applied', name }));
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    client.release();
  }
  return applied;
}

/** True when every migration file on disk is recorded as applied. */
export async function migrationsCurrent(db: pg.Pool | pg.PoolClient, dir = migrationsDir): Promise<boolean> {
  const files = await listMigrations(dir);
  const exists = await db.query(`SELECT to_regclass('public.schema_migrations') AS t`);
  if (!exists.rows[0]?.t) return files.length === 0;
  const res = await db.query<{ name: string }>('SELECT name FROM schema_migrations');
  const done = new Set(res.rows.map((r) => r.name));
  return files.every((f) => done.has(f));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const pool = createPool({ max: 1, applicationName: 'andx-migrate' });
  migrate(pool)
    .then((applied) => {
      console.error(JSON.stringify({ msg: 'migrations complete', applied: applied.length }));
      return pool.end();
    })
    .catch(async (err) => {
      console.error(JSON.stringify({ msg: 'migration failed', error: String(err) }));
      await pool.end();
      process.exit(1);
    });
}
