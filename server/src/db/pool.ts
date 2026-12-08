import pg from 'pg';

// BIGINT / COUNT(*) come back as strings by default; all our bigint values fit safely in a JS number.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number.parseInt(v, 10));

export type Db = pg.Pool;
/** A client inside an open transaction. */
export type Tx = pg.PoolClient;
/** Anything that can run a query: the pool or a transaction client. */
export type Queryable = Pick<pg.Pool, 'query'>;

export function createPool(connectionString: string): Db {
  return new pg.Pool({ connectionString, max: 20 });
}

const RETRYABLE = new Set(['40P01', '40001']); // deadlock_detected, serialization_failure

/**
 * Runs `fn` in a transaction. Deadlocks are avoided by a fixed lock order (customer → order → products by id
 * → coupon), but if Postgres still aborts one for a deadlock/serialization failure the whole function is
 * re-run, so `fn` must only have database side effects (or idempotent ones).
 */
export async function withTx<T>(db: Db, fn: (tx: Tx) => Promise<T>, retries = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      const code = (err as { code?: string }).code;
      if (attempt < retries && code && RETRYABLE.has(code)) continue;
      throw err;
    } finally {
      client.release();
    }
  }
}

/** Fails fast with a helpful message when migrations have not been run. */
export async function assertSchema(db: Queryable): Promise<void> {
  try {
    await db.query('SELECT 1 FROM orders LIMIT 0');
  } catch (err) {
    throw new Error(`Database schema is missing or unreachable (${(err as Error).message}). Run \`pnpm db:migrate\` first.`);
  }
}
