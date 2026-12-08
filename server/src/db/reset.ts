import { setTimeout as sleep } from 'node:timers/promises';
import { config } from '../config.js';
import { closeQueues, createQueues } from '../jobs/queues.js';
import { migrate } from './migrate.js';
import { createPool } from './pool.js';
import { seed } from './seed.js';

/** Drops everything (database and this app's queues) and rebuilds it. Development only. */
if (config.NODE_ENV === 'production') throw new Error('db:reset is disabled in production');

const db = createPool(config.DATABASE_URL);
try {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  const r = await seed(db);
  console.log(`database reset; seeded ${r.customers} customers, ${r.products} products`);
} finally {
  await db.end();
}

// Stale delayed jobs would only be no-ops, but clear them so queue dashboards start clean.
const queues = createQueues(config);
try {
  await Promise.race([
    Promise.all(Object.values(queues).map((q) => q.obliterate({ force: true }))),
    sleep(3_000).then(() => {
      throw new Error('timed out');
    }),
  ]);
  console.log('queues cleared');
} catch (err) {
  console.warn(`could not clear queues (is Redis running?): ${(err as Error).message}`);
} finally {
  await Promise.race([closeQueues(queues).catch(() => undefined), sleep(1_000)]);
  process.exit(0); // don't wait for a reconnecting Redis client
}
