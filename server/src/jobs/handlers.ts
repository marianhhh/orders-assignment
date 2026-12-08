import { UnrecoverableError, type Job } from 'bullmq';
import type { Db } from '../db/pool.js';
import type { EmailProvider } from '../notifications/emailProvider.js';
import { markNotificationFailed, sendNotification } from '../notifications/notificationService.js';
import { expireOrder, expireOverdueOrders, markRefundFailed, processRefund, type RefundProvider } from '../orders/orderService.js';
import { JOB } from '../outbox/outbox.js';
import { pruneOldRecords } from '../outbox/relay.js';

export interface HandlerDeps {
  db: Db;
  emailProvider: EmailProvider;
  refundProvider: RefundProvider;
}

type JobLike = Pick<Job, 'name' | 'data' | 'attemptsMade' | 'opts'>;

/** True when this run is the last one BullMQ will make (attemptsMade counts previous failures). */
export const isFinalAttempt = (job: JobLike) => job.attemptsMade + 1 >= (job.opts.attempts ?? 1);

/** Runs `work`; if it fails on the last attempt, records the permanent failure in Postgres before rethrowing. */
async function withDeadLetter<T>(job: JobLike, work: () => Promise<T>, onGiveUp: (error: string) => Promise<void>) {
  try {
    return await work();
  } catch (err) {
    // UnrecoverableError (e.g. a permanently invalid recipient) skips the remaining retries in BullMQ.
    if (err instanceof UnrecoverableError || isFinalAttempt(job)) await onGiveUp((err as Error).message);
    throw err;
  }
}

export function createHandlers({ db, emailProvider, refundProvider }: HandlerDeps) {
  return {
    async orders(job: JobLike) {
      switch (job.name) {
        case JOB.expireOrder:
          return expireOrder(db, job.data.orderId);
        case JOB.sweepExpiredOrders: {
          const expired = await expireOverdueOrders(db);
          await pruneOldRecords(db);
          return { expired };
        }
        default:
          throw new Error(`unknown job ${job.name}`);
      }
    },
    async emails(job: JobLike) {
      const id: string = job.data.notificationId;
      return withDeadLetter(job, () => sendNotification(db, emailProvider, id), (e) => markNotificationFailed(db, id, e));
    },
    async refunds(job: JobLike) {
      const { refundId, requestCount } = job.data as { refundId: string; requestCount: number };
      return withDeadLetter(
        job,
        () => processRefund(db, refundProvider, refundId, requestCount),
        (e) => markRefundFailed(db, refundId, requestCount, e),
      );
    },
  };
}
