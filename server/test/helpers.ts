import { afterAll, beforeEach } from 'vitest';
import { config } from '../src/config.js';
import { createPool, type Db } from '../src/db/pool.js';
import { seed } from '../src/db/seed.js';
import { buildApp } from '../src/http/app.js';
import type { OrderDto } from '../src/orders/orderRepository.js';

/** One pool + app per test file; tables are truncated and re-seeded before every test. */
export function setupTestContext() {
  const db: Db = createPool(config.TEST_DATABASE_URL);
  const app = buildApp({ db, orderTtlSeconds: 600 });

  beforeEach(async () => {
    await db.query(`TRUNCATE customers, coupons, products, orders, order_items, payment_attempts, refunds,
      notifications, order_events, outbox, idempotency_keys RESTART IDENTITY CASCADE`);
    await seed(db);
  });
  afterAll(async () => {
    await app.close();
    await db.end();
  });

  const api = {
    async createOrder(body: object, key?: string) {
      const res = await app.inject({
        method: 'POST', url: '/api/orders', payload: body, headers: key ? { 'idempotency-key': key } : {},
      });
      return { status: res.statusCode, body: res.json(), headers: res.headers };
    },
    async pay(id: string, outcome: 'success' | 'failure', key?: string) {
      const res = await app.inject({
        method: 'POST', url: `/api/orders/${id}/payments`, payload: { outcome },
        headers: key ? { 'idempotency-key': key } : {},
      });
      return { status: res.statusCode, body: res.json(), headers: res.headers };
    },
    async refund(id: string, key?: string) {
      const res = await app.inject({
        method: 'POST', url: `/api/orders/${id}/refund`, headers: key ? { 'idempotency-key': key } : {},
      });
      return { status: res.statusCode, body: res.json() };
    },
    async getOrder(id: string): Promise<OrderDto> {
      return (await app.inject({ method: 'GET', url: `/api/orders/${id}` })).json();
    },
    /** Creates an order and asserts success. */
    async placeOrder(body: object): Promise<OrderDto> {
      const res = await api.createOrder(body);
      if (res.status !== 201) throw new Error(`expected 201, got ${res.status}: ${JSON.stringify(res.body)}`);
      return res.body;
    },
  };

  const sql = {
    stock: async (productId: string) =>
      (await db.query<{ in_stock: number }>('SELECT in_stock FROM products WHERE id = $1', [productId])).rows[0]!.in_stock,
    coupon: async (customerId: string, code: string) =>
      (await db.query('SELECT * FROM coupons WHERE customer_id = $1 AND code = $2', [customerId, code])).rows[0],
    customer: async (id: string) => (await db.query('SELECT * FROM customers WHERE id = $1', [id])).rows[0],
    order: async (id: string) => (await db.query('SELECT * FROM orders WHERE id = $1', [id])).rows[0],
    outbox: async (queue?: string) =>
      (await db.query('SELECT * FROM outbox WHERE ($1::text IS NULL OR queue = $1) ORDER BY id', [queue ?? null])).rows,
    /** Moves the payment window into the past: time is controlled through data, never by sleeping. */
    makeOverdue: async (orderId: string) =>
      db.query(`UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = $1`, [orderId]),
  };

  return { db, app, api, sql };
}

export const ALICE = 'alice@example.com'; // GB / GBP, coupons WELCOME10, FURNITURE20, SUMMER50 (expired)
export const BOB = 'bob@example.ie'; // IE / EUR, coupons TECH15, SAVE12.5
export const CIARA = 'ciara@example.ie'; // IE / GBP
export const EMMA = 'emma+fail@example.com'; // every email fails
export const FINN = 'finn+refundfail@example.ie'; // every refund fails
