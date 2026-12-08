import { config } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';

/** Rebuilds the schema of the dedicated test database once per run. Never touches DATABASE_URL. */
export default async function setup() {
  const url = config.TEST_DATABASE_URL;
  if (!new URL(url).pathname.endsWith('_test')) {
    throw new Error(`Refusing to run tests against "${url}": the database name must end with "_test".`);
  }
  const db = createPool(url);
  try {
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(db, () => undefined);
  } finally {
    await db.end();
  }
}
