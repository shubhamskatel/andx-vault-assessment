// /health must not claim ready before migrations; migrations are idempotent.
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
    const app = buildServer({ pool, namespace: async () => null, cursorSecret: 'x', datasetKind: 'chain', logLevel: 'silent' });
    const before = await app.inject({ method: 'GET', url: '/health' });
    expect(before.statusCode).toBe(503);
    expect(before.json()).toMatchObject({ ready: false, migrations: 'pending' });

    const first = await migrate(pool, undefined, () => {});
    expect(first.length).toBeGreaterThan(0);
    const second = await migrate(pool, undefined, () => {});
    expect(second).toEqual([]);

    const after = await app.inject({ method: 'GET', url: '/health' });
    expect(after.statusCode).toBe(200);
    // Process is ready, but there is no deployment yet, so the data is not claimed healthy.
    expect(after.json()).toMatchObject({ ready: true, dataHealthy: false, migrations: 'current', indexer: { status: 'no_deployment' } });
    await app.close();
  });
});
