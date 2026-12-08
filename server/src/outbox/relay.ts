import { withTx, type Db } from '../db/pool.js';
import type { QueueName } from './outbox.js';

export interface PublishedJob {
  queue: QueueName;
  name: string;
  jobId: string;
  payload: Record<string, unknown>;
  delayMs: number;
}

export interface JobPublisher {
  publish(job: PublishedJob): Promise<void>;
}

interface OutboxRow {
  id: number;
  queue: QueueName;
  job_name: string;
  job_id: string;
  payload: Record<string, unknown>;
  delay_ms: number;
}

/**
 * Publishes pending outbox rows to the queue. Several relays may run at once: SKIP LOCKED hands each row to
 * one of them. If the process dies after publishing but before committing, the row is published again with
 * the same deterministic jobId, which BullMQ ignores; handlers are idempotent regardless.
 * Delays are computed from the database clock.
 */
export async function relayOutbox(
  db: Db,
  publisher: JobPublisher,
  // Small batches keep the transaction (held while talking to Redis) short.
  batchSize = 50,
  onError?: (jobId: string, err: Error) => void,
): Promise<number> {
  return withTx(db, async (tx) => {
    const { rows } = await tx.query<OutboxRow>(
      `SELECT id, queue, job_name, job_id, payload,
              GREATEST(0, CEIL(EXTRACT(EPOCH FROM (run_at - now())) * 1000))::bigint AS delay_ms
       FROM outbox WHERE published_at IS NULL AND next_attempt_at <= now()
       ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );
    let published = 0;
    for (const row of rows) {
      try {
        await publisher.publish({
          queue: row.queue,
          name: row.job_name,
          jobId: row.job_id,
          payload: row.payload,
          delayMs: row.delay_ms ?? 0,
        });
      } catch (err) {
        // Keep the row and back off exponentially (max 5 min). A row that fails deterministically ("poison")
        // is retried rarely and never blocks the rows behind it; during a Redis outage every row backs off
        // and is published once Redis is back. Nothing is lost either way.
        await tx.query(
          `UPDATE outbox SET attempts = attempts + 1, last_error = $2,
             next_attempt_at = now() + make_interval(secs => LEAST(300, power(2, attempts)))
           WHERE id = $1`,
          [row.id, (err as Error).message],
        );
        onError?.(row.job_id, err as Error);
        continue;
      }
      await tx.query('UPDATE outbox SET published_at = now(), attempts = attempts + 1, last_error = NULL WHERE id = $1', [row.id]);
      published++;
    }
    return published;
  });
}

/** Housekeeping run with the expiry sweep: published outbox rows and idempotency keys are kept for a while only. */
export async function pruneOldRecords(db: Db): Promise<void> {
  await db.query(`DELETE FROM outbox WHERE published_at < now() - interval '7 days'`);
  await db.query(`DELETE FROM idempotency_keys WHERE created_at < now() - interval '24 hours'`);
}
