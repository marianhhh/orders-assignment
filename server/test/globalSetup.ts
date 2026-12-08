import pg from 'pg';
import { config } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';

const RUN_LOCK = 727_002;

/**
 * Rebuilds the schema of the dedicated test database once per run. Never touches DATABASE_URL.
 * Holds a session advisory lock for the whole run, so two concurrent runs against the same test database
 * fail fast instead of truncating each other's data.
 */
export default async function setup() {
  const url = config.TEST_DATABASE_URL;
  if (!new URL(url).pathname.endsWith('_test')) {
    throw new Error(`Refusing to run tests against "${url}": the database name must end with "_test".`);
  }
  const lock = new pg.Client({ connectionString: url });
  await lock.connect();
  const { rows } = await lock.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [RUN_LOCK]);
  if (!rows[0]?.ok) {
    await lock.end();
    throw new Error('Another integration test run is using this test database. Wait for it or set TEST_DATABASE_URL.');
  }

  const db = createPool(url);
  try {
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(db, () => undefined);
  } finally {
    await db.end();
  }
  return async () => {
    await lock.end(); // releases the advisory lock
  };
}
