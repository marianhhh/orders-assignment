import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/domain/errors.js';
import { expireOrder, payOrder, type PaymentInput } from '../../src/orders/orderService.js';
import { ALICE, BOB, CIARA, EMMA, FINN, setupTestContext } from '../helpers.js';

const { api, sql, db } = setupTestContext();
const ctx = { db, orderTtlSeconds: 600 };

/** Calls the service directly; thrown business errors become their HTTP status, as the API would send them. */
const pay = (orderId: string, input: PaymentInput) =>
  payOrder(ctx, orderId, input).then(
    (r) => ({ status: r.status, code: (r.body as { code?: string }).code }),
    (e: unknown) => {
      if (e instanceof AppError) return { status: e.status, code: e.code };
      throw e;
    },
  );

describe('concurrency', () => {
  it('two customers racing for the last unit: exactly one wins, stock never goes negative', async () => {
    for (let round = 0; round < 10; round++) {
      await db.query(`UPDATE products SET in_stock = 1 WHERE id = 'prd_bookshelf'`);
      const results = await Promise.all(
        [ALICE, BOB, CIARA].map((email) =>
          api.createOrder({ email, items: [{ productId: 'prd_bookshelf', quantity: 1 }] }),
        ),
      );
      // Bob pays in EUR, the bookshelf has a EUR price too, so all three compete.
      expect(results.filter((r) => r.status === 201)).toHaveLength(1);
      expect(results.filter((r) => r.status === 409).every((r) => r.body.code === 'INSUFFICIENT_STOCK')).toBe(true);
      expect(await sql.stock('prd_bookshelf')).toBe(0);
    }
  });

  it('orders locking the same products in opposite order do not deadlock', async () => {
    const ab = [{ productId: 'prd_mug', quantity: 1 }, { productId: 'prd_floor_lamp', quantity: 1 }];
    const ba = [...ab].reverse();
    const results = await Promise.all(
      // Six different customers, so requests are not serialised by the per-customer lock.
      Array.from({ length: 20 }, (_, i) =>
        api.createOrder({ email: [ALICE, BOB, CIARA, 'daniel@example.co.uk', EMMA, FINN][i % 6], items: i % 2 ? ab : ba }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array(20).fill(201));
    expect(await sql.stock('prd_mug')).toBe(180);
    expect(await sql.stock('prd_floor_lamp')).toBe(10);
  });

  it('payment racing the expiry job after the window closed: always expired, released exactly once', async () => {
    for (let round = 0; round < 20; round++) {
      const order = await api.placeOrder({ email: ALICE, couponCode: 'WELCOME10', items: [{ productId: 'prd_oak_desk', quantity: 1 }] });
      await sql.makeOverdue(order.id);
      const abandonedBefore = (await sql.customer('cus_alice')).abandoned_orders_count;

      const [payment] = await Promise.all([
        pay(order.id, { outcome: 'success' }),
        expireOrder(db, order.id),
        expireOrder(db, order.id), // duplicate job delivery
      ]);

      expect(payment).toEqual({ status: 409, code: 'ORDER_EXPIRED' });
      expect((await sql.order(order.id)).payment_status).toBe('expired');
      expect(await sql.stock('prd_oak_desk')).toBe(5);
      expect((await sql.customer('cus_alice')).abandoned_orders_count).toBe(abandonedBefore + 1);
      expect(await sql.coupon('cus_alice', 'WELCOME10')).toMatchObject({ status: 'available' });
    }
  });

  it('payment racing the expiry job before the window closed: the payment wins, expiry is a no-op', async () => {
    for (let round = 0; round < 20; round++) {
      const order = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] });
      const [payment, expiry] = await Promise.all([pay(order.id, { outcome: 'success' }), expireOrder(db, order.id)]);
      expect(payment.status).toBe(200);
      expect(expiry).toBe('noop');
      expect((await sql.order(order.id)).payment_status).toBe('paid');
    }
  });

  it('two concurrent successful payments (different keys) charge once', async () => {
    const order = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] });
    const results = await Promise.all([api.pay(order.id, 'success', 'a'), api.pay(order.id, 'success', 'b')]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const { rows } = await db.query(`SELECT count(*) AS n FROM payment_attempts WHERE outcome = 'succeeded'`);
    expect(rows[0].n).toBe(1);
    expect((await sql.customer('cus_alice')).completed_orders_count).toBe(4);
    expect(await sql.outbox('emails')).toHaveLength(1);
  });
});
