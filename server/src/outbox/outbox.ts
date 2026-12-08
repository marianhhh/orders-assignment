import type { Tx } from '../db/pool.js';

export const QUEUE = { orders: 'orders', emails: 'emails', refunds: 'refunds' } as const;
export type QueueName = (typeof QUEUE)[keyof typeof QUEUE];

export const JOB = {
  expireOrder: 'expire-order',
  sweepExpiredOrders: 'sweep-expired-orders',
  sendEmail: 'send-email',
  processRefund: 'process-refund',
} as const;

export interface OutboxMessage {
  queue: QueueName;
  jobName: string;
  /** Deterministic and unique per logical job (no ':' — BullMQ forbids it in custom ids). */
  jobId: string;
  payload: Record<string, unknown>;
  /** Delayed job: run at this database timestamp. */
  runAt?: Date;
}

/** Records a job in the same transaction as the state change that caused it. Duplicate job ids are ignored. */
export async function enqueue(tx: Tx, msg: OutboxMessage): Promise<void> {
  await tx.query(
    `INSERT INTO outbox (queue, job_name, job_id, payload, run_at) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (job_id) DO NOTHING`,
    [msg.queue, msg.jobName, msg.jobId, JSON.stringify(msg.payload), msg.runAt ?? null],
  );
}
