// Indexer process: single writer per database (session advisory lock), waits for
// deployments.json (written by `make seed`), then runs the projection loop.
import { readFile } from 'node:fs/promises';
import { ViemChainSource } from '../chain/viemSource.js';
import { config } from '../config.js';
import { createPool } from '../db/pool.js';
import { Indexer } from './Indexer.js';
import { RetryScheduler } from './RetryScheduler.js';

/** Session-level advisory lock key: whoever holds it owns the checkpoint. */
export const INDEXER_LOCK_KEY = 0x414e4458_0002n; // "ANDX" + 2

const POLL_MS = Number(process.env.INDEXER_POLL_MS ?? 1000);
const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), svc: 'indexer', msg, ...extra }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Deployment {
  chainId: number;
  address: string;
  deploymentBlock: string;
}

async function readDeployment(): Promise<Deployment | null> {
  try {
    return JSON.parse(await readFile(config.deploymentsPath(), 'utf8')) as Deployment;
  } catch {
    return null;
  }
}

const pool = createPool({ max: 4, applicationName: 'andx-indexer' });

// A dedicated connection holds the lock for the whole process lifetime. If the process dies,
// Postgres ends the session and releases the lock, so a restarted indexer can take over.
// A second instance cannot get the lock and exits, so two writers never own the checkpoint.
const lockClient = await pool.connect();
const got = await lockClient.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [INDEXER_LOCK_KEY.toString()]);
if (!got.rows[0]?.ok) {
  log('another indexer owns the checkpoint; exiting');
  lockClient.release();
  await pool.end();
  process.exit(2);
}
log('acquired indexer lock');

let stopping = false;
const stop = async (signal: string) => {
  stopping = true;
  log('stopping', { signal });
  lockClient.release();
  await pool.end().catch(() => {});
  process.exit(0);
};
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));

let dep = await readDeployment();
while (!dep && !stopping) {
  log('waiting for deployments.json (run `make seed`)', { path: config.deploymentsPath() });
  await sleep(5_000);
  dep = await readDeployment();
}
if (!dep) process.exit(0);
if (BigInt(dep.chainId) !== BigInt(config.chainId())) {
  log('deployment chainId does not match CHAIN_ID; refusing to index', { deployment: dep.chainId, expected: config.chainId() });
  process.exit(1);
}

const contract = dep.address.toLowerCase();
const ns = { chainId: BigInt(dep.chainId), contract };
const chain = new ViemChainSource(config.rpcUrl(), contract as `0x${string}`);
const scheduler = new RetryScheduler(pool, ns);
const indexer = new Indexer(pool, chain, ns, scheduler, { log });

for (;;) {
  try {
    await indexer.init(BigInt(dep.deploymentBlock));
    break;
  } catch (err) {
    log('init failed; retrying', { error: (err as Error).message });
    await sleep(2_000);
  }
}
log('indexing', { chainId: dep.chainId, contract, deploymentBlock: dep.deploymentBlock });

while (!stopping) {
  // A redeploy (e.g. after `make reset` + `make seed`) changes the namespace: restart cleanly.
  const now = await readDeployment();
  if (now && now.address.toLowerCase() !== contract) {
    log('deployment changed; restarting to index the new contract', { from: contract, to: now.address });
    await stop('deployment-changed');
  }
  try {
    const r = await indexer.step();
    if (r.kind === 'idle') await sleep(POLL_MS);
    else if (r.kind === 'waiting_retry') await sleep(Math.min(r.dueInMs, POLL_MS));
    else if (r.kind === 'deep_reorg' || r.kind === 'halted') await sleep(5 * POLL_MS);
    // committed / rolled_back / retry_scheduled / conflict: continue immediately
  } catch (err) {
    log('step failed (non-RPC); backing off', { error: (err as Error).message });
    await sleep(2_000);
  }
}
