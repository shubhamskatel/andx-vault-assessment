// Central configuration. Every value comes from the environment; see .env.example.
// Nothing here is a production credential: the local chain keys and secrets are test-only.

function required(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') throw new Error(`missing required env var ${name}`);
  return v;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`env var ${name} must be a non-negative integer`);
  return n;
}

export const config = {
  databaseUrl: () => required('DATABASE_URL'),
  rpcUrl: () => required('RPC_URL'),
  chainId: () => int('CHAIN_ID', 31337),
  apiPort: () => int('API_PORT', 8080),
  dbPoolMax: () => int('DB_POOL_MAX', 10),
  /** Path to deployments.json written by `make seed`. */
  deploymentsPath: () => process.env.DEPLOYMENTS_PATH ?? '/deployments/deployments.json',
  /** "chain" for the real projection, "synthetic" for the isolated load-test dataset. */
  datasetKind: () => (process.env.DATASET_KIND === 'synthetic' ? 'synthetic' : 'chain'),
};
