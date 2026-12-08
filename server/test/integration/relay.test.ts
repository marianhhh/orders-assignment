import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Worker } from 'bullmq';
import { describe, expect, it } from 'vitest';
import { config } from '../../src/config.js';
import { createHandlers } from '../../src/jobs/handlers.js';
import { closeQueues, createQueues, redisConnection } from '../../src/jobs/queues.js';
import { FileEmailProvider } from '../../src/notifications/emailProvider.js';
import { QUEUE } from '../../src/outbox/outbox.js';
import { relayOutbox, type PublishedJob } from '../../src/outbox/relay.js';
import { SimulatedRefundProvider } from '../../src/refunds/refundProvider.js';
import { ALICE, setupTestContext } from '../helpers.js';

const { api, sql, db } = setupTestContext();

describe('outbox relay', () => {
  it('publishes pending rows once, with the delay computed from the database clock', async () => {
    const order = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] });
    const published: PublishedJob[] = [];
    const publisher = { publish: async (j: PublishedJob) => void published.push(j) };

    expect(await relayOutbox(db, publisher)).toBe(1);
    expect(await relayOutbox(db, publisher)).toBe(0);
    expect(published[0]).toMatchObject({ queue: 'orders', name: 'expire-order', jobId: `expire-${order.id}` });
    expect(published[0]!.delayMs).toBeGreaterThan(599_000);
    expect(published[0]!.delayMs).toBeLessThanOrEqual(600_000);
  });

  it('a row that keeps failing does not block the rows behind it', async () => {
    const a = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] });
    const b = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] });
    const published: string[] = [];
    const publisher = {
      publish: async (j: PublishedJob) => {
        if (j.jobId === `expire-${a.id}`) throw new Error('poison');
        published.push(j.jobId);
      },
    };
    await relayOutbox(db, publisher);
    expect(published).toEqual([`expire-${b.id}`]);
    const [poison] = await sql.outbox();
    expect(poison).toMatchObject({ job_id: `expire-${a.id}`, published_at: null, attempts: 1, last_error: 'poison' });
    expect(new Date(poison.next_attempt_at).getTime()).toBeGreaterThan(Date.now() - 5_000);
    expect(await relayOutbox(db, publisher)).toBe(0); // backing off, not hot-looping
  });
});

describe('end to end through BullMQ (needs Redis)', () => {
  it('relay → queue → worker expires an overdue order; a re-published job runs once', async () => {
    const testConfig = { ...config, QUEUE_PREFIX: `test-${randomUUID()}` };
    const queues = createQueues(testConfig);
    const handlers = createHandlers({
      db, emailProvider: new FileEmailProvider('/dev/null/never'), refundProvider: new SimulatedRefundProvider(0, 0),
    });
    const worker = new Worker(QUEUE.orders, async (job) => handlers.orders(job), {
      connection: redisConnection(testConfig.REDIS_URL), prefix: testConfig.QUEUE_PREFIX,
    });
    try {
      const order = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 1 }] });
      await sql.makeOverdue(order.id);
      await db.query(`UPDATE outbox SET run_at = now()`); // due now

      const publisher = {
        publish: async (j: PublishedJob) => {
          await queues[j.queue].add(j.name, j.payload, { jobId: j.jobId, delay: j.delayMs });
        },
      };
      await relayOutbox(db, publisher);
      // Simulate a relay crash after publishing but before marking the row: it gets published again.
      await db.query(`UPDATE outbox SET published_at = NULL`);
      await relayOutbox(db, publisher);

      for (let i = 0; i < 50 && (await sql.order(order.id)).payment_status !== 'expired'; i++) await sleep(100);
      await sleep(300);
      expect((await sql.order(order.id)).payment_status).toBe('expired');
      expect(await sql.stock('prd_oak_desk')).toBe(5);
      const { rows } = await db.query(`SELECT count(*) AS n FROM order_events WHERE type = 'order_expired'`);
      expect(rows[0].n).toBe(1);
      expect(await queues.orders.getJobCounts('completed')).toEqual({ completed: 1 });
    } finally {
      await worker.close();
      await Promise.all(Object.values(queues).map((q) => q.obliterate({ force: true })));
      await closeQueues(queues);
    }
  });
});
