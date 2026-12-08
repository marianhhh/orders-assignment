import { config } from './config.js';
import { assertSchema, createPool } from './db/pool.js';
import { buildApp } from './http/app.js';

/** HTTP API process: stateless, run as many instances as needed behind a load balancer. */
const db = createPool(config.DATABASE_URL);
await assertSchema(db);

const app = buildApp({
  db,
  orderTtlSeconds: config.ORDER_TTL_SECONDS,
  logger: {
    level: config.LOG_LEVEL,
    transport: process.stdout.isTTY ? { target: 'pino-pretty' } : undefined,
  },
});

await app.listen({ port: config.API_PORT, host: '0.0.0.0' });

async function shutdown(signal: string) {
  app.log.info({ signal }, 'shutting down api');
  await app.close(); // stops accepting connections, finishes in-flight requests
  await db.end();
  process.exit(0);
}
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
