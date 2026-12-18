import { config } from '../config.js';
import { createPool } from '../db/pool.js';
import { buildServer } from './server.js';

const pool = createPool({ applicationName: 'andx-api' });
const app = buildServer({ pool });

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ host: '0.0.0.0', port: config.apiPort() });
