// Smoke test for the Phase 0 skeleton: migrations apply idempotently and /health
// reports not-ready before migrations and ready after.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { migrate } from '../src/db/migrate.js';
import { freshDatabase } from './helpers/db.js';

let pool: pg.Pool;
let drop: () => Promise<void>;

beforeAll(async () => {
  ({ pool, drop } = await freshDatabase('health'));
});
afterAll(async () => {
  await drop();
});

describe('/health', () => {
  it('is 503 before migrations and 200 after; migrations are idempotent', async () => {
    const app = buildServer({ pool });
    const before = await app.inject({ method: 'GET', url: '/health' });
    expect(before.statusCode).toBe(503);
    expect(before.json().migrations).toBe('pending');

    const first = await migrate(pool, undefined, () => {});
    expect(first.length).toBeGreaterThan(0);
    const second = await migrate(pool, undefined, () => {});
    expect(second).toEqual([]);

    const after = await app.inject({ method: 'GET', url: '/health' });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toMatchObject({ ready: true, database: 'ok', migrations: 'current' });
    await app.close();
  });
});
