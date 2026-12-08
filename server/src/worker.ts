import { setTimeout as sleep } from 'node:timers/promises';
import { Worker } from 'bullmq';
import { pino } from 'pino';
import { config } from './config.js';
import { assertSchema, createPool } from './db/pool.js';
import { createHandlers } from './jobs/handlers.js';
import { closeQueues, createQueues, redisConnection } from './jobs/queues.js';
import { FileEmailProvider } from './notifications/emailProvider.js';
import { JOB, QUEUE } from './outbox/outbox.js';
import { relayOutbox } from './outbox/relay.js';
import { SimulatedRefundProvider } from './refunds/refundProvider.js';

/**
 * Background process (scale horizontally, independently of the API):
 *  - outbox relay: Postgres → BullMQ
 *  - consumers: order expiry, emails, refunds
 *  - scheduler: repeatable expiry sweep (one schedule per cluster via upsertJobScheduler)
 */
const log = pino({ level: config.LOG_LEVEL, transport: process.stdout.isTTY ? { target: 'pino-pretty' } : undefined });

const db = createPool(config.DATABASE_URL);
await assertSchema(db);
const queues = createQueues(config);
const connection = redisConnection(config.REDIS_URL);

// The orders queue (expire jobs, sweeps) needs no dead-letter bookkeeping: if an expire job exhausts its retries,
// the next sweep expires the order anyway.
const handlers = createHandlers({
  db,
  emailProvider: new FileEmailProvider(config.EMAIL_OUTPUT_DIR, config.EMAIL_FAILURE_RATE),
  refundProvider: new SimulatedRefundProvider(config.REFUND_FAILURE_RATE),
});

const workers = [
  new Worker(QUEUE.orders, handlers.orders, { connection, prefix: config.QUEUE_PREFIX, concurrency: 5 }),
  new Worker(QUEUE.emails, handlers.emails, { connection, prefix: config.QUEUE_PREFIX, concurrency: 10 }),
  new Worker(QUEUE.refunds, handlers.refunds, { connection, prefix: config.QUEUE_PREFIX, concurrency: 5 }),
];
for (const w of workers) {
  w.on('completed', (job, result) => log.info({ queue: w.name, job: job.name, jobId: job.id, result }, 'job completed'));
  w.on('failed', (job, err) =>
    log.warn({ queue: w.name, job: job?.name, jobId: job?.id, attempt: job?.attemptsMade, err: err.message }, 'job failed'),
  );
  w.on('error', (err) => log.error({ err }, 'worker error'));
}

await queues.orders.upsertJobScheduler(
  'expiry-sweeper',
  { every: config.EXPIRY_SWEEP_INTERVAL_MS },
  { name: JOB.sweepExpiredOrders, opts: { attempts: 1, removeOnComplete: true, removeOnFail: 100 } },
);

let running = true;
const relayLoop = (async () => {
  const publisher = {
    publish: async (j: { queue: keyof typeof queues; name: string; jobId: string; payload: object; delayMs: number }) => {
      await queues[j.queue].add(j.name, j.payload, { jobId: j.jobId, delay: j.delayMs });
    },
  };
  while (running) {
    try {
      const n = await relayOutbox(db, publisher, 50, (jobId, err) => log.error({ jobId, err: err.message }, 'outbox publish failed'));
      if (n > 0) log.debug({ published: n }, 'outbox relayed');
      if (n > 0) continue; // drain backlog without waiting
    } catch (err) {
      log.error({ err }, 'outbox relay error');
    }
    await sleep(config.OUTBOX_POLL_INTERVAL_MS);
  }
})();

log.info({ prefix: config.QUEUE_PREFIX }, 'worker started: relay, consumers and expiry sweeper running');

async function shutdown(signal: string) {
  log.info({ signal }, 'shutting down worker');
  running = false;
  await relayLoop;
  await Promise.all(workers.map((w) => w.close())); // waits for in-flight jobs
  await closeQueues(queues);
  await db.end();
  process.exit(0);
}
process.on('unhandledRejection', (err) => log.error({ err }, 'unhandled rejection'));
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
