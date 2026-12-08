import type { Db, Tx } from '../db/pool.js';
import { recordEvent } from '../orders/events.js';
import { findOrderDto } from '../orders/orderRepository.js';
import { enqueue, JOB, QUEUE } from '../outbox/outbox.js';
import type { EmailProvider } from './emailProvider.js';
import { renderEmail, type NotificationType } from './templates.js';

/**
 * Records a notification and its send job in the caller's transaction (transactional outbox).
 * At most one notification of each type per order, so a duplicate trigger enqueues nothing.
 */
export async function createNotification(tx: Tx, orderId: string, type: NotificationType, recipient: string) {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO notifications (order_id, type, recipient) VALUES ($1, $2, $3)
     ON CONFLICT (order_id, type) DO NOTHING RETURNING id`,
    [orderId, type, recipient],
  );
  if (!rows[0]) return;
  await enqueue(tx, {
    queue: QUEUE.emails,
    jobName: JOB.sendEmail,
    jobId: `email-${rows[0].id}`,
    payload: { notificationId: rows[0].id },
  });
}

interface NotificationRow {
  id: string;
  order_id: string;
  type: NotificationType;
  recipient: string;
  status: 'pending' | 'sent' | 'failed';
}

/**
 * Sends one notification. Idempotent: already-sent (or given-up) notifications are skipped.
 * Throws on provider failure so the queue retries with backoff. Never touches order or payment status.
 */
export async function sendNotification(db: Db, provider: EmailProvider, notificationId: string): Promise<'sent' | 'noop'> {
  const { rows } = await db.query<NotificationRow>('SELECT * FROM notifications WHERE id = $1', [notificationId]);
  const n = rows[0];
  if (!n || n.status !== 'pending') return 'noop';
  const order = await findOrderDto(db, n.order_id);
  if (!order) return 'noop';

  await db.query('UPDATE notifications SET attempts = attempts + 1 WHERE id = $1', [n.id]);
  const email = renderEmail(n.type, order);
  try {
    await provider.send({ to: n.recipient, ...email, idempotencyKey: n.id, tag: `${order.number}-${n.type}` });
  } catch (err) {
    await db.query('UPDATE notifications SET last_error = $2 WHERE id = $1', [n.id, (err as Error).message]);
    throw err;
  }
  const updated = await db.query(
    `UPDATE notifications SET status = 'sent', sent_at = now(), last_error = NULL WHERE id = $1 AND status = 'pending'`,
    [n.id],
  );
  if (updated.rowCount) await recordEvent(db, n.order_id, 'email_sent', { type: n.type, recipient: n.recipient });
  return 'sent';
}

/** Called once retries are exhausted ("dead letter"): visible in the UI; the payment stays untouched. */
export async function markNotificationFailed(db: Db, notificationId: string, error: string): Promise<void> {
  const { rows } = await db.query<{ order_id: string; type: string }>(
    `UPDATE notifications SET status = 'failed', last_error = $2 WHERE id = $1 AND status = 'pending'
     RETURNING order_id, type`,
    [notificationId, error],
  );
  if (rows[0]) await recordEvent(db, rows[0].order_id, 'email_failed', { type: rows[0].type, error });
}
