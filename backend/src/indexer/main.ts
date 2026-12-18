// Indexer process entrypoint.
// Phase 0: proves single-writer ownership and connectivity only. The scan / commit / reorg
// loop is added in Phase 3.
import { createPublicClient, http } from 'viem';
import { config } from '../config.js';
import { createPool } from '../db/pool.js';

/** Session-level advisory lock key: whoever holds it owns the checkpoint. */
export const INDEXER_LOCK_KEY = 0x414e4458_0002n; // "ANDX" + 2

const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), svc: 'indexer', msg, ...extra }));

const pool = createPool({ max: 3, applicationName: 'andx-indexer' });
// A dedicated connection holds the lock for the whole process lifetime. If the process dies,
// Postgres drops the session and releases the lock, so a restarted indexer can take over.
const lockClient = await pool.connect();
const got = await lockClient.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [
  INDEXER_LOCK_KEY.toString(),
]);
if (!got.rows[0]?.ok) {
  log('another indexer owns the checkpoint; exiting');
  lockClient.release();
  await pool.end();
  process.exit(2);
}
log('acquired indexer lock');

const client = createPublicClient({ transport: http(config.rpcUrl(), { timeout: 5_000, retryCount: 0 }) });

let stopping = false;
const stop = async () => {
  stopping = true;
  lockClient.release();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());

while (!stopping) {
  try {
    const head = await client.getBlockNumber();
    log('heartbeat', { chainHead: head.toString() });
  } catch (err) {
    log('rpc error', { error: (err as Error).message });
  }
  await new Promise((r) => setTimeout(r, 10_000));
}
