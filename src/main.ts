import { loadEnv } from './config/env.js';
import { migrate } from './db/migrate.js';
import { buildApp } from './http/app.js';
import { createPool } from './infra/db/pool.js';

const env = loadEnv();
await migrate(env.DATABASE_URL);
const pool = createPool(env.DATABASE_URL, (err) => app.log.error({ err }, 'database connection lost'));
const app = buildApp({ pool, env });

const shutdown = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await app.listen({ port: env.PORT, host: '0.0.0.0' });
