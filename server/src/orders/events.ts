import type { Queryable } from '../db/pool.js';

export type OrderEventType =
  | 'order_created'
  | 'payment_failed'
  | 'payment_succeeded'
  | 'order_expired'
  | 'refund_requested'
  | 'refund_succeeded'
  | 'refund_failed'
  | 'email_sent'
  | 'email_failed';

export async function recordEvent(
  q: Queryable,
  orderId: string,
  type: OrderEventType,
  data: Record<string, unknown> = {},
): Promise<void> {
  await q.query('INSERT INTO order_events (order_id, type, data) VALUES ($1, $2, $3)', [orderId, type, JSON.stringify(data)]);
}
