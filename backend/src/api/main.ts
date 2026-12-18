import { readFile } from 'node:fs/promises';
import { config } from '../config.js';
import { createPool } from '../db/pool.js';
import type { Namespace } from '../indexer/RetryScheduler.js';
import { buildServer } from './server.js';

const pool = createPool({ applicationName: 'andx-api' });

// Namespace: the deployment in deployments.json (chain dataset), otherwise the single indexed
// vault in the database (synthetic perf dataset). Cached briefly; re-read so a redeploy is picked up.
let cached: { at: number; ns: Namespace | null } = { at: 0, ns: null };
async function namespace(): Promise<Namespace | null> {
  if (Date.now() - cached.at < 5_000) return cached.ns;
  let ns: Namespace | null = null;
  try {
    const d = JSON.parse(await readFile(config.deploymentsPath(), 'utf8')) as { chainId: number; address: string };
    ns = { chainId: BigInt(d.chainId), contract: d.address.toLowerCase() };
  } catch {
    const r = await pool.query<{ chain_id: string; contract: string }>(
      'SELECT chain_id, contract FROM indexer_state ORDER BY updated_at DESC LIMIT 1',
    );
    const row = r.rows[0];
    if (row) ns = { chainId: BigInt(row.chain_id), contract: row.contract };
  }
  cached = { at: Date.now(), ns };
  return ns;
}

const secret = process.env.CURSOR_HMAC_SECRET;
if (!secret) throw new Error('CURSOR_HMAC_SECRET is required');

const app = buildServer({
  pool,
  namespace,
  cursorSecret: secret,
  datasetKind: config.datasetKind(),
  rateLimitMax: Number(process.env.RATE_LIMIT_MAX ?? 600),
});

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ host: '0.0.0.0', port: config.apiPort() });
