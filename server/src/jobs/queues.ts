import { Queue, type ConnectionOptions, type DefaultJobOptions } from 'bullmq';
import type { Config } from '../config.js';
import { QUEUE, type QueueName } from '../outbox/outbox.js';

/** BullMQ connection options from a redis:// URL. maxRetriesPerRequest must be null for workers. */
export function redisConnection(url: string): ConnectionOptions {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username || undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0,
    maxRetriesPerRequest: null,
  };
}

const keep = { removeOnComplete: { age: 24 * 3600, count: 1000 }, removeOnFail: { age: 7 * 24 * 3600, count: 5000 } };

/** Retry policy per queue. The failed set is the dead letter; Postgres stays the source of truth for the UI. */
export function jobOptions(config: Pick<Config, 'EMAIL_MAX_ATTEMPTS' | 'REFUND_MAX_ATTEMPTS'>): Record<QueueName, DefaultJobOptions> {
  return {
    [QUEUE.orders]: { attempts: 5, backoff: { type: 'exponential', delay: 1_000 }, ...keep },
    // 2s, 4s, 8s, 16s … between email attempts
    [QUEUE.emails]: { attempts: config.EMAIL_MAX_ATTEMPTS, backoff: { type: 'exponential', delay: 2_000 }, ...keep },
    [QUEUE.refunds]: { attempts: config.REFUND_MAX_ATTEMPTS, backoff: { type: 'exponential', delay: 2_000 }, ...keep },
  };
}

export type Queues = Record<QueueName, Queue>;

export function createQueues(config: Config): Queues {
  const connection = redisConnection(config.REDIS_URL);
  const options = jobOptions(config);
  const make = (name: QueueName) =>
    new Queue(name, { connection, prefix: config.QUEUE_PREFIX, defaultJobOptions: options[name] });
  return { orders: make(QUEUE.orders), emails: make(QUEUE.emails), refunds: make(QUEUE.refunds) };
}

export async function closeQueues(queues: Queues): Promise<void> {
  await Promise.all(Object.values(queues).map((q) => q.close()));
}
