import type { Queryable } from '../db/pool.js';
import type { Category, Country, Currency } from '../domain/money.js';
import {
  availableActions,
  effectivePaymentStatus,
  orderStatusFor,
  type OrderAction,
  type OrderStatus,
  type PaymentStatus,
} from '../domain/stateMachine.js';

export interface OrderRow {
  id: string;
  order_number: number;
  customer_id: string;
  customer_email: string;
  customer_name: string;
  delivery_country: Country;
  currency: Currency;
  vat_rate_bps: number;
  coupon_id: string | null;
  coupon_code: string | null;
  coupon_bps: number | null;
  coupon_category: Category | null;
  subtotal_minor: number;
  discount_minor: number;
  vat_minor: number;
  total_minor: number;
  order_status: OrderStatus;
  payment_status: PaymentStatus;
  expires_at: Date;
  paid_at: Date | null;
  cancelled_at: Date | null;
  refunded_at: Date | null;
  created_at: Date;
  /** expires_at <= now(), evaluated by the database clock. */
  past_expiry: boolean;
}

export const ORDER_COLUMNS = 'o.*, (o.expires_at <= now()) AS past_expiry';

export const formatOrderNumber = (n: number) => `FO-${String(n).padStart(6, '0')}`;

export interface OrderDto {
  id: string;
  number: string;
  customer: { id: string; name: string; email: string };
  deliveryCountry: Country;
  currency: Currency;
  vatRateBps: number;
  coupon: { code: string; discountBps: number; category: Category | null } | null;
  items: {
    productId: string;
    name: string;
    category: Category | null;
    unitPriceMinor: number;
    quantity: number;
    netMinor: number;
    discountMinor: number;
    vatMinor: number;
    totalMinor: number;
  }[];
  totals: { subtotalMinor: number; discountMinor: number; vatMinor: number; totalMinor: number };
  orderStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  availableActions: OrderAction[];
  expiresAt: string;
  paidAt: string | null;
  cancelledAt: string | null;
  refundedAt: string | null;
  createdAt: string;
  payments: { id: string; outcome: 'succeeded' | 'failed'; failureReason: string | null; createdAt: string }[];
  refund: {
    status: 'pending' | 'succeeded' | 'failed';
    amountMinor: number;
    requestCount: number;
    attempts: number;
    lastError: string | null;
    requestedAt: string;
    completedAt: string | null;
  } | null;
  notifications: { type: string; recipient: string; status: string; attempts: number; lastError: string | null; sentAt: string | null }[];
  events: { type: string; data: Record<string, unknown>; createdAt: string }[];
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Status fields as clients should see them (see effectivePaymentStatus). */
export function presentStatus(row: Pick<OrderRow, 'payment_status' | 'past_expiry'>) {
  const paymentStatus = effectivePaymentStatus(row.payment_status, row.past_expiry);
  return {
    paymentStatus,
    orderStatus: orderStatusFor(paymentStatus),
    availableActions: availableActions(row.payment_status, row.past_expiry),
  };
}

export async function findOrderDto(q: Queryable, orderId: string): Promise<OrderDto | null> {
  const { rows } = await q.query<OrderRow>(`SELECT ${ORDER_COLUMNS} FROM orders o WHERE o.id = $1`, [orderId]);
  const o = rows[0];
  if (!o) return null;

  // Sequential on purpose: `q` may be a transaction client, which must not run queries concurrently.
  const items = await q.query('SELECT * FROM order_items WHERE order_id = $1 ORDER BY position', [orderId]);
  const payments = await q.query('SELECT * FROM payment_attempts WHERE order_id = $1 ORDER BY created_at, id', [orderId]);
  const refunds = await q.query('SELECT * FROM refunds WHERE order_id = $1', [orderId]);
  const notifications = await q.query('SELECT * FROM notifications WHERE order_id = $1 ORDER BY created_at', [orderId]);
  const events = await q.query('SELECT * FROM order_events WHERE order_id = $1 ORDER BY id', [orderId]);
  const refund = refunds.rows[0];

  return {
    id: o.id,
    number: formatOrderNumber(o.order_number),
    customer: { id: o.customer_id, name: o.customer_name, email: o.customer_email },
    deliveryCountry: o.delivery_country,
    currency: o.currency,
    vatRateBps: o.vat_rate_bps,
    coupon: o.coupon_code ? { code: o.coupon_code, discountBps: o.coupon_bps!, category: o.coupon_category } : null,
    items: items.rows.map((i) => ({
      productId: i.product_id,
      name: i.product_name,
      category: i.product_category,
      unitPriceMinor: i.unit_price_minor,
      quantity: i.quantity,
      netMinor: i.net_minor,
      discountMinor: i.discount_minor,
      vatMinor: i.vat_minor,
      totalMinor: i.total_minor,
    })),
    totals: {
      subtotalMinor: o.subtotal_minor,
      discountMinor: o.discount_minor,
      vatMinor: o.vat_minor,
      totalMinor: o.total_minor,
    },
    ...presentStatus(o),
    expiresAt: o.expires_at.toISOString(),
    paidAt: iso(o.paid_at),
    cancelledAt: iso(o.cancelled_at),
    refundedAt: iso(o.refunded_at),
    createdAt: o.created_at.toISOString(),
    payments: payments.rows.map((p) => ({
      id: p.id,
      outcome: p.outcome,
      failureReason: p.failure_reason,
      createdAt: p.created_at.toISOString(),
    })),
    refund: refund
      ? {
          status: refund.status,
          amountMinor: refund.amount_minor,
          requestCount: refund.request_count,
          attempts: refund.attempts,
          lastError: refund.last_error,
          requestedAt: refund.requested_at.toISOString(),
          completedAt: iso(refund.completed_at),
        }
      : null,
    notifications: notifications.rows.map((n) => ({
      type: n.type,
      recipient: n.recipient,
      status: n.status,
      attempts: n.attempts,
      lastError: n.last_error,
      sentAt: iso(n.sent_at),
    })),
    events: events.rows.map((e) => ({ type: e.type, data: e.data, createdAt: e.created_at.toISOString() })),
  };
}

export interface OrderSummaryDto {
  id: string;
  number: string;
  createdAt: string;
  currency: Currency;
  totalMinor: number;
  itemCount: number;
  orderStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  availableActions: OrderAction[];
  expiresAt: string;
}

export async function listOrdersByEmail(
  q: Queryable,
  email: string,
  limit: number,
  offset: number,
): Promise<{ orders: OrderSummaryDto[]; total: number }> {
  const list = await q.query<OrderRow & { item_count: number; total: number }>(
    `SELECT ${ORDER_COLUMNS}, count(*) OVER () AS total,
            (SELECT COALESCE(sum(quantity), 0)::int FROM order_items i WHERE i.order_id = o.id) AS item_count
     FROM orders o JOIN customers c ON c.id = o.customer_id
     WHERE lower(c.email) = lower($1)
     ORDER BY o.created_at DESC, o.order_number DESC
     LIMIT $2 OFFSET $3`,
    [email, limit, offset],
  );
  return {
    total: list.rows[0]?.total ?? 0,
    orders: list.rows.map((o) => ({
      id: o.id,
      number: formatOrderNumber(o.order_number),
      createdAt: o.created_at.toISOString(),
      currency: o.currency,
      totalMinor: o.total_minor,
      itemCount: o.item_count,
      ...presentStatus(o),
      expiresAt: o.expires_at.toISOString(),
    })),
  };
}
