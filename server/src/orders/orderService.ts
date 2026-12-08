import { withTx, type Db, type Queryable, type Tx } from '../db/pool.js';
import { checkCouponEligibility, COUPON_MESSAGES, type CouponState } from '../domain/coupons.js';
import { AppError, conflict, notFound, unprocessable } from '../domain/errors.js';
import { SUPPORTED_COUNTRIES, VAT_RATE_BPS, type Category, type Country, type Currency } from '../domain/money.js';
import { priceOrder, type PricedOrder, type PricingCoupon } from '../domain/pricing.js';
import { UNPAID, type PaymentStatus } from '../domain/stateMachine.js';
import { idempotent, problem, type HttpResult } from '../http/idempotency.js';
import { createNotification } from '../notifications/notificationService.js';
import { enqueue, JOB, QUEUE } from '../outbox/outbox.js';
import { recordEvent } from './events.js';
import { findOrderDto, ORDER_COLUMNS, type OrderRow } from './orderRepository.js';

export const MAX_QUANTITY_PER_LINE = 100;

export interface OrderItemInput {
  productId: string;
  quantity: number;
}

export interface OrderInput {
  email: string;
  items: OrderItemInput[];
  couponCode?: string;
}

export interface OrdersContext {
  db: Db;
  orderTtlSeconds: number;
}

interface CustomerRow {
  id: string;
  name: string;
  email: string;
  delivery_country: Country;
  order_currency: Currency;
}

interface ProductRow {
  id: string;
  name: string;
  category: Category | null;
  in_stock: number;
  allow_selling_when_out_of_stock: boolean;
  price_gbp_minor: number | null;
  price_eur_minor: number | null;
}

interface CouponRow {
  id: string;
  code: string;
  expired: boolean;
  discount_bps: number;
  category: Category | null;
  status: CouponState['status'];
  /** reserved by an unpaid order whose payment window has already closed */
  reservation_lapsed: boolean;
}

interface Draft {
  customer: CustomerRow;
  vatRateBps: number;
  coupon: CouponRow | null;
  pricing: PricedOrder;
}

// ─────────────────────────────────────────────────────────────────────────────
// Building and pricing a draft (shared by quote and create)
// ─────────────────────────────────────────────────────────────────────────────

async function findCustomer(q: Queryable, email: string, lock: boolean): Promise<CustomerRow> {
  const { rows } = await q.query<CustomerRow>(
    `SELECT id, name, email, delivery_country, order_currency FROM customers
     WHERE lower(email) = lower($1) ${lock ? 'FOR UPDATE' : ''}`,
    [email.trim()],
  );
  if (!rows[0]) throw notFound('CUSTOMER_NOT_FOUND', 'No customer is registered with this email address.');
  return rows[0];
}

/** Merges duplicate product lines and sorts by product id (the lock order for products). */
function normaliseItems(items: OrderItemInput[]): OrderItemInput[] {
  const merged = new Map<string, number>();
  for (const { productId, quantity } of items) {
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw unprocessable('INVALID_QUANTITY', 'Quantities must be positive whole numbers.', { productId });
    }
  }
  for (const { productId, quantity } of items) merged.set(productId, (merged.get(productId) ?? 0) + quantity);
  const result = [...merged].map(([productId, quantity]) => ({ productId, quantity }));
  for (const item of result) {
    if (item.quantity > MAX_QUANTITY_PER_LINE) {
      throw unprocessable('QUANTITY_TOO_LARGE', `At most ${MAX_QUANTITY_PER_LINE} units of a product per order.`, {
        productId: item.productId,
      });
    }
  }
  return result.sort((a, b) => (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0));
}

const priceIn = (p: ProductRow, currency: Currency) => (currency === 'GBP' ? p.price_gbp_minor : p.price_eur_minor);

async function buildDraft(q: Queryable, customer: CustomerRow, input: OrderInput, lock: boolean): Promise<Draft> {
  const country = customer.delivery_country;
  if (!SUPPORTED_COUNTRIES.includes(country)) {
    throw unprocessable('UNSUPPORTED_COUNTRY', `Orders cannot be delivered to ${country}.`);
  }
  const currency = customer.order_currency;
  const items = normaliseItems(input.items);
  if (items.length === 0) throw unprocessable('EMPTY_ORDER', 'An order must contain at least one product.');

  // Rows are locked in id order (the global lock order). Any deadlock Postgres still detects in an unforeseen
  // path aborts one transaction, which withTx retries.
  const { rows: products } = await q.query<ProductRow>(
    `SELECT id, name, category, in_stock, allow_selling_when_out_of_stock, price_gbp_minor, price_eur_minor
     FROM products WHERE id = ANY($1) ORDER BY id ${lock ? 'FOR UPDATE' : ''}`,
    [items.map((i) => i.productId)],
  );
  const byId = new Map(products.map((p) => [p.id, p]));
  const missing = items.filter((i) => !byId.has(i.productId)).map((i) => i.productId);
  if (missing.length) throw unprocessable('PRODUCT_NOT_FOUND', 'Some products do not exist.', { productIds: missing });

  const lines = items.map(({ productId, quantity }) => {
    const p = byId.get(productId)!;
    const unitPriceMinor = priceIn(p, currency);
    if (unitPriceMinor === null) {
      throw unprocessable('PRODUCT_NOT_AVAILABLE_IN_CURRENCY', `"${p.name}" is not sold in ${currency}.`, {
        productId, currency,
      });
    }
    if (!p.allow_selling_when_out_of_stock && p.in_stock < quantity) {
      throw conflict('INSUFFICIENT_STOCK', `Only ${Math.max(0, p.in_stock)} × "${p.name}" left in stock.`, {
        productId, requested: quantity, available: Math.max(0, p.in_stock),
      });
    }
    return { productId, name: p.name, category: p.category, unitPriceMinor, quantity };
  });

  let coupon: CouponRow | null = null;
  if (input.couponCode) {
    // Strictly the customer's own coupons: an unknown code and another customer's code look the same.
    const { rows } = await q.query<CouponRow>(
      `SELECT c.id, c.code, c.expired, c.discount_bps, c.category, c.status,
              (c.status = 'reserved' AND o.payment_status IN ('pending', 'failed') AND o.expires_at <= now())
                AS reservation_lapsed
       FROM coupons c LEFT JOIN orders o ON o.id = c.reserved_order_id
       WHERE c.customer_id = $1 AND lower(c.code) = lower($2)
       ${lock ? 'FOR UPDATE OF c' : ''}`,
      [customer.id, input.couponCode.trim()],
    );
    coupon = rows[0] ?? null;
    if (!coupon) throw unprocessable('COUPON_NOT_FOUND', 'This coupon code is not valid.');
    const reason = checkCouponEligibility(
      {
        code: coupon.code,
        discountBps: coupon.discount_bps,
        category: coupon.category,
        expired: coupon.expired,
        status: coupon.reservation_lapsed ? 'available' : coupon.status,
      },
      lines.map((l) => l.category),
    );
    if (reason) throw unprocessable(reason, COUPON_MESSAGES[reason], { couponCode: coupon.code });
  }

  const vatRateBps = VAT_RATE_BPS[country];
  const pricingCoupon: PricingCoupon | undefined = coupon
    ? { code: coupon.code, discountBps: coupon.discount_bps, category: coupon.category }
    : undefined;
  return { customer, vatRateBps, coupon, pricing: priceOrder(lines, vatRateBps, pricingCoupon) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Quote (read only)
// ─────────────────────────────────────────────────────────────────────────────

export async function quoteOrder(ctx: OrdersContext, input: OrderInput) {
  const customer = await findCustomer(ctx.db, input.email, false);
  let draft: Draft;
  let couponError: { code: string; message: string } | null = null;
  try {
    draft = await buildDraft(ctx.db, customer, input, false);
  } catch (err) {
    // A bad coupon should not hide the rest of the quote: price without it and report why.
    if (!(err instanceof AppError) || !err.code.startsWith('COUPON_')) throw err;
    couponError = { code: err.code, message: err.message };
    draft = await buildDraft(ctx.db, customer, { ...input, couponCode: undefined }, false);
  }
  const { pricing } = draft;
  return {
    customer: { id: customer.id, name: customer.name, email: customer.email },
    deliveryCountry: customer.delivery_country,
    currency: customer.order_currency,
    vatRateBps: draft.vatRateBps,
    coupon: draft.coupon
      ? { code: draft.coupon.code, discountBps: draft.coupon.discount_bps, category: draft.coupon.category }
      : null,
    couponError,
    items: pricing.lines,
    totals: {
      subtotalMinor: pricing.subtotalMinor,
      discountMinor: pricing.discountMinor,
      vatMinor: pricing.vatMinor,
      totalMinor: pricing.totalMinor,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Locking & expiry
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Locks an existing order following the global lock order: customer → order.
 * (Order creation also starts with the customer row, so these paths cannot deadlock with it.)
 */
async function lockOrder(tx: Tx, orderId: string): Promise<OrderRow | null> {
  const { rows: owner } = await tx.query<{ customer_id: string }>('SELECT customer_id FROM orders WHERE id = $1', [orderId]);
  if (!owner[0]) return null;
  await tx.query('SELECT 1 FROM customers WHERE id = $1 FOR UPDATE', [owner[0].customer_id]);
  const { rows } = await tx.query<OrderRow>(`SELECT ${ORDER_COLUMNS} FROM orders o WHERE o.id = $1 FOR UPDATE`, [orderId]);
  return rows[0] ?? null;
}

/**
 * Expires an unpaid order whose payment window has closed and releases what it held.
 * Guarded by a conditional UPDATE using the database clock: a no-op (false) if the order was paid or already
 * expired in the meantime, so duplicate jobs, the sweeper and payment-time checks can all call it safely.
 * Caller must hold the customer and order locks.
 */
async function expireLocked(tx: Tx, orderId: string): Promise<boolean> {
  const updated = await tx.query<{ customer_id: string; payment_status: PaymentStatus }>(
    `UPDATE orders SET payment_status = 'expired', order_status = 'cancelled', cancelled_at = now()
     WHERE id = $1 AND payment_status IN ('pending', 'failed') AND expires_at <= now()
     RETURNING customer_id`,
    [orderId],
  );
  const row = updated.rows[0];
  if (!row) return false;

  // Release reserved stock (products locked in id order, like everywhere else).
  await tx.query(
    `SELECT p.id FROM products p JOIN order_items i ON i.product_id = p.id
     WHERE i.order_id = $1 ORDER BY p.id FOR UPDATE OF p`,
    [orderId],
  );
  await tx.query(
    `UPDATE products p SET in_stock = p.in_stock + i.quantity
     FROM order_items i WHERE i.order_id = $1 AND p.id = i.product_id`,
    [orderId],
  );
  // Release the coupon reservation.
  await tx.query(
    `UPDATE coupons SET status = 'available', reserved_order_id = NULL
     WHERE reserved_order_id = $1 AND status = 'reserved'`,
    [orderId],
  );
  await tx.query('UPDATE customers SET abandoned_orders_count = abandoned_orders_count + 1 WHERE id = $1', [row.customer_id]);
  await recordEvent(tx, orderId, 'order_expired');
  return true;
}

/** Job handler for the delayed `expire-order` job. Never trusts the payload: re-checks everything under lock. */
export async function expireOrder(db: Db, orderId: string): Promise<'expired' | 'noop'> {
  return withTx(db, async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (!order) return 'noop'; // e.g. a stale job after a database reset
    return (await expireLocked(tx, orderId)) ? 'expired' : 'noop';
  });
}

/**
 * Safety net for lost delayed jobs (Redis data loss, worker down for a long time). Scheduled once per cluster
 * by a BullMQ job scheduler; even if two sweeps overlapped they would only duplicate work: each order is
 * expired in its own transaction under lock with a conditional update.
 */
export async function expireOverdueOrders(db: Db, batchSize = 200): Promise<number> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM orders WHERE payment_status IN ('pending', 'failed') AND expires_at <= now()
     ORDER BY expires_at LIMIT $1`,
    [batchSize],
  );
  let expired = 0;
  for (const { id } of rows) if ((await expireOrder(db, id)) === 'expired') expired++;
  return expired;
}

// ─────────────────────────────────────────────────────────────────────────────
// Commands
// ─────────────────────────────────────────────────────────────────────────────

export async function createOrder(ctx: OrdersContext, input: OrderInput, idempotencyKey?: string): Promise<HttpResult> {
  return withTx(ctx.db, (tx) =>
    idempotent(tx, 'POST /orders', idempotencyKey, input, async () => {
      // Lock order: customer → (overdue orders) → products by id → coupon.
      const customer = await findCustomer(tx, input.email, true);

      // Free whatever this customer's lapsed orders still hold (stock, coupon) before reserving again,
      // instead of making them wait for the expiry job/sweeper.
      const { rows: overdue } = await tx.query<{ id: string }>(
        `SELECT id FROM orders WHERE customer_id = $1 AND payment_status IN ('pending', 'failed')
         AND expires_at <= now() ORDER BY id FOR UPDATE`,
        [customer.id],
      );
      // Lock every product touched by this transaction (released + newly reserved) in ONE id-ordered step,
      // so the global "products by id" lock order holds across both phases.
      await tx.query(
        `SELECT id FROM products
         WHERE id = ANY($1) OR id IN (SELECT product_id FROM order_items WHERE order_id = ANY($2))
         ORDER BY id FOR UPDATE`,
        [input.items.map((i) => i.productId), overdue.map((o) => o.id)],
      );
      for (const { id } of overdue) await expireLocked(tx, id);

      const draft = await buildDraft(tx, customer, input, true);
      const { pricing, coupon } = draft;

      const { rows } = await tx.query<{ id: string; expires_at: Date }>(
        `INSERT INTO orders (customer_id, customer_email, customer_name, delivery_country, currency, vat_rate_bps,
           coupon_id, coupon_code, coupon_bps, coupon_category,
           subtotal_minor, discount_minor, vat_minor, total_minor,
           order_status, payment_status, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
           'awaiting_payment', 'pending', now() + make_interval(secs => $15))
         RETURNING id, expires_at`,
        [
          customer.id, customer.email, customer.name, customer.delivery_country, customer.order_currency, draft.vatRateBps,
          coupon?.id ?? null, coupon?.code ?? null, coupon?.discount_bps ?? null, coupon?.category ?? null,
          pricing.subtotalMinor, pricing.discountMinor, pricing.vatMinor, pricing.totalMinor,
          ctx.orderTtlSeconds,
        ],
      );
      const order = rows[0]!;

      for (const [position, line] of pricing.lines.entries()) {
        await tx.query(
          `INSERT INTO order_items (order_id, position, product_id, product_name, product_category, unit_price_minor,
             quantity, net_minor, discount_minor, vat_minor, total_minor)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            order.id, position, line.productId, line.name, line.category, line.unitPriceMinor,
            line.quantity, line.netMinor, line.discountMinor, line.vatMinor, line.totalMinor,
          ],
        );
        // Reserve stock. Rows are already locked; back-orderable products may go negative.
        await tx.query('UPDATE products SET in_stock = in_stock - $2 WHERE id = $1', [line.productId, line.quantity]);
      }

      if (coupon) {
        // Release a lapsed reservation (always this customer's own order, already expired above) and reserve.
        await tx.query(
          `UPDATE coupons SET status = 'reserved', reserved_order_id = $2 WHERE id = $1`,
          [coupon.id, order.id],
        );
      }

      await recordEvent(tx, order.id, 'order_created', {
        totalMinor: pricing.totalMinor,
        currency: customer.order_currency,
        couponCode: coupon?.code ?? null,
      });
      await enqueue(tx, {
        queue: QUEUE.orders,
        jobName: JOB.expireOrder,
        jobId: `expire-${order.id}`,
        payload: { orderId: order.id },
        runAt: order.expires_at,
      });

      return { status: 201, body: await findOrderDto(tx, order.id) };
    }),
  );
}

export type PaymentOutcome = 'success' | 'failure';

export interface PaymentInput {
  outcome: PaymentOutcome;
  failureReason?: string;
}

export async function payOrder(
  ctx: OrdersContext,
  orderId: string,
  input: PaymentInput,
  idempotencyKey?: string,
): Promise<HttpResult> {
  return withTx(ctx.db, (tx) =>
    idempotent(tx, 'POST /orders/:id/payments', idempotencyKey, { orderId, ...input }, async () => {
      const order = await lockOrder(tx, orderId);
      if (!order) throw notFound('ORDER_NOT_FOUND', 'Order not found.');

      if (UNPAID.includes(order.payment_status) && order.past_expiry) {
        // The window closed (database clock) but the expiry job has not run yet: expire it now and refuse.
        // Returned rather than thrown so the expiry commits.
        await expireLocked(tx, orderId);
        return { status: 409, body: problem(409, 'ORDER_EXPIRED', 'The payment window for this order has closed.') };
      }
      if (order.payment_status === 'expired') {
        throw conflict('ORDER_EXPIRED', 'The payment window for this order has closed.');
      }
      if (!UNPAID.includes(order.payment_status)) {
        throw conflict('ORDER_NOT_PAYABLE', `This order cannot be paid (payment status: ${order.payment_status}).`, {
          paymentStatus: order.payment_status,
        });
      }

      if (input.outcome === 'failure') {
        const reason = input.failureReason ?? 'card_declined';
        await tx.query(`INSERT INTO payment_attempts (order_id, outcome, failure_reason) VALUES ($1, 'failed', $2)`, [
          orderId, reason,
        ]);
        await tx.query(`UPDATE orders SET payment_status = 'failed' WHERE id = $1`, [orderId]);
        await recordEvent(tx, orderId, 'payment_failed', { reason });
      } else {
        await tx.query(`INSERT INTO payment_attempts (order_id, outcome) VALUES ($1, 'succeeded')`, [orderId]);
        await tx.query(
          `UPDATE orders SET payment_status = 'paid', order_status = 'confirmed', paid_at = now() WHERE id = $1`,
          [orderId],
        );
        await tx.query(`UPDATE coupons SET status = 'used', used_at = now() WHERE reserved_order_id = $1`, [orderId]);
        await tx.query('UPDATE customers SET completed_orders_count = completed_orders_count + 1 WHERE id = $1', [
          order.customer_id,
        ]);
        await recordEvent(tx, orderId, 'payment_succeeded', { amountMinor: order.total_minor, currency: order.currency });
        // Confirmation email goes through the outbox: it cannot delay or fail the payment.
        await createNotification(tx, orderId, 'order_confirmation', order.customer_email);
      }
      return { status: 200, body: await findOrderDto(tx, orderId) };
    }),
  );
}

export async function requestRefund(ctx: OrdersContext, orderId: string, idempotencyKey?: string): Promise<HttpResult> {
  return withTx(ctx.db, (tx) =>
    idempotent(tx, 'POST /orders/:id/refund', idempotencyKey, { orderId }, async () => {
      const order = await lockOrder(tx, orderId);
      if (!order) throw notFound('ORDER_NOT_FOUND', 'Order not found.');
      if (order.payment_status !== 'paid' && order.payment_status !== 'refund_failed') {
        throw conflict('REFUND_NOT_ALLOWED', `A refund cannot be requested in payment status "${order.payment_status}".`, {
          paymentStatus: order.payment_status,
        });
      }
      await tx.query(`UPDATE orders SET payment_status = 'refund_pending' WHERE id = $1`, [orderId]);
      // Full refunds only: one refund row per order, re-armed if a previous attempt failed.
      const { rows } = await tx.query<{ id: string; request_count: number }>(
        `INSERT INTO refunds (order_id, amount_minor, currency, status) VALUES ($1, $2, $3, 'pending')
         ON CONFLICT (order_id) DO UPDATE SET status = 'pending', request_count = refunds.request_count + 1,
           attempts = 0, last_error = NULL, requested_at = now()
         RETURNING id, request_count`,
        [orderId, order.total_minor, order.currency],
      );
      const refund = rows[0]!;
      await recordEvent(tx, orderId, 'refund_requested', { amountMinor: order.total_minor });
      await enqueue(tx, {
        queue: QUEUE.refunds,
        jobName: JOB.processRefund,
        jobId: `refund-${refund.id}-${refund.request_count}`, // a re-request after failure is a new job
        payload: { refundId: refund.id, requestCount: refund.request_count },
      });
      return { status: 202, body: await findOrderDto(tx, orderId) };
    }),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Refund processing (worker side)
// ─────────────────────────────────────────────────────────────────────────────

export interface RefundRequest {
  /** `<refundId>-<requestCount>`: stable across retries of one request, new when a failed refund is re-requested. */
  idempotencyKey: string;
  /** 1 for the first request, 2 after one re-request, … */
  requestNumber: number;
  amountMinor: number;
  currency: Currency;
  customerEmail: string;
}

export interface RefundProvider {
  refund(req: RefundRequest): Promise<{ providerRef: string }>;
}

interface RefundJobRow {
  id: string;
  order_id: string;
  amount_minor: number;
  currency: Currency;
  status: string;
  request_count: number;
  payment_status: PaymentStatus;
  customer_email: string;
}

/** Calls the (simulated) provider and settles the refund. Throws on provider failure so the queue retries. */
export async function processRefund(
  db: Db,
  provider: RefundProvider,
  refundId: string,
  requestCount: number,
): Promise<'refunded' | 'noop'> {
  const { rows } = await db.query<RefundJobRow>(
    `SELECT r.id, r.order_id, r.amount_minor, r.currency, r.status, r.request_count, o.payment_status, o.customer_email
     FROM refunds r JOIN orders o ON o.id = r.order_id WHERE r.id = $1`,
    [refundId],
  );
  const refund = rows[0];
  // Stale job (an older request of a re-requested refund) or already settled: nothing to do.
  if (!refund || refund.status !== 'pending' || refund.request_count !== requestCount) return 'noop';
  if (refund.payment_status !== 'refund_pending') return 'noop';

  await db.query('UPDATE refunds SET attempts = attempts + 1 WHERE id = $1', [refundId]);
  let providerRef: string;
  try {
    // If we crash after the provider succeeded but before committing, the retry sends the same key and the
    // provider returns the original result instead of refunding twice.
    ({ providerRef } = await provider.refund({
      idempotencyKey: `${refundId}-${requestCount}`,
      requestNumber: requestCount,
      amountMinor: refund.amount_minor,
      currency: refund.currency,
      customerEmail: refund.customer_email,
    }));
  } catch (err) {
    await db.query('UPDATE refunds SET last_error = $2 WHERE id = $1', [refundId, (err as Error).message]);
    throw err;
  }

  return withTx(db, async (tx) => {
    const order = await lockOrder(tx, refund.order_id);
    if (!order || order.payment_status !== 'refund_pending') return 'noop';
    await tx.query(
      `UPDATE refunds SET status = 'succeeded', completed_at = now(), provider_ref = $2, last_error = NULL WHERE id = $1`,
      [refundId, providerRef],
    );
    await tx.query(
      `UPDATE orders SET payment_status = 'refunded', order_status = 'refunded', refunded_at = now() WHERE id = $1`,
      [refund.order_id],
    );
    await recordEvent(tx, refund.order_id, 'refund_succeeded', { providerRef });
    await createNotification(tx, refund.order_id, 'refund_confirmation', order.customer_email);
    return 'refunded' as const;
  });
}

/** Called after the last retry failed: the refund is parked as `refund_failed` and may be requested again. */
export async function markRefundFailed(db: Db, refundId: string, requestCount: number, error: string): Promise<void> {
  await withTx(db, async (tx) => {
    const { rows } = await tx.query<{ order_id: string }>(
      `SELECT order_id FROM refunds WHERE id = $1 AND request_count = $2 AND status = 'pending'`,
      [refundId, requestCount],
    );
    if (!rows[0]) return; // a newer request owns this refund now
    const order = await lockOrder(tx, rows[0].order_id);
    if (!order || order.payment_status !== 'refund_pending') return;
    await tx.query(`UPDATE refunds SET status = 'failed', last_error = $2 WHERE id = $1`, [refundId, error]);
    await tx.query(`UPDATE orders SET payment_status = 'refund_failed' WHERE id = $1`, [order.id]);
    await recordEvent(tx, order.id, 'refund_failed', { error });
  });
}
