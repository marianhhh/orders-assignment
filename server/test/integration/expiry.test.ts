import { describe, expect, it } from 'vitest';
import { expireOrder, expireOverdueOrders } from '../../src/orders/orderService.js';
import { ALICE, setupTestContext } from '../helpers.js';

const { api, sql, db, app } = setupTestContext();

describe('order expiry', () => {
  it('schedules a delayed expiry job at expires_at through the outbox', async () => {
    const order = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] });
    const [job] = await sql.outbox('orders');
    expect(job).toMatchObject({ job_name: 'expire-order', job_id: `expire-${order.id}`, payload: { orderId: order.id } });
    expect(new Date(job.run_at).toISOString()).toBe(order.expiresAt);
    const created = new Date(order.createdAt).getTime();
    expect(new Date(order.expiresAt).getTime() - created).toBe(600_000);
  });

  it('the sweeper expires only overdue unpaid orders and releases stock and coupon', async () => {
    const overdue = await api.placeOrder({ email: ALICE, couponCode: 'WELCOME10', items: [{ productId: 'prd_oak_desk', quantity: 2 }] });
    const failedOverdue = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] });
    const fresh = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] });
    const paid = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] });
    await api.pay(failedOverdue.id, 'failure');
    await api.pay(paid.id, 'success');
    for (const o of [overdue, failedOverdue, paid]) await sql.makeOverdue(o.id);

    expect(await expireOverdueOrders(db)).toBe(2);

    expect((await sql.order(overdue.id)).payment_status).toBe('expired');
    expect((await sql.order(overdue.id)).order_status).toBe('cancelled');
    expect((await sql.order(failedOverdue.id)).payment_status).toBe('expired');
    expect((await sql.order(fresh.id)).payment_status).toBe('pending');
    expect((await sql.order(paid.id)).payment_status).toBe('paid');
    expect(await sql.stock('prd_oak_desk')).toBe(5);
    expect(await sql.stock('prd_mug')).toBe(198); // fresh + paid still hold theirs
    expect(await sql.coupon('cus_alice', 'WELCOME10')).toMatchObject({ status: 'available', reserved_order_id: null });
    expect((await sql.customer('cus_alice')).abandoned_orders_count).toBe(2);

    const timeline = (await api.getOrder(overdue.id)).events.map((e) => e.type);
    expect(timeline).toEqual(['order_created', 'order_expired']);
  });

  it('is idempotent: running again (or a late delayed job) changes nothing', async () => {
    const order = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 1 }] });
    await sql.makeOverdue(order.id);
    await expireOverdueOrders(db);
    expect(await expireOverdueOrders(db)).toBe(0);
    expect(await expireOrder(db, order.id)).toBe('noop');
    expect(await sql.stock('prd_oak_desk')).toBe(5);
    expect((await sql.customer('cus_alice')).abandoned_orders_count).toBe(1);
  });

  it('an early or stale expiry job is a no-op', async () => {
    const order = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] });
    expect(await expireOrder(db, order.id)).toBe('noop'); // window still open
    expect(await expireOrder(db, '00000000-0000-0000-0000-000000000000')).toBe('noop'); // order gone (e.g. db reset)
  });

  it('a new order immediately reuses the coupon and stock of the customer’s lapsed order', async () => {
    const lapsed = await api.placeOrder({ email: ALICE, couponCode: 'FURNITURE20', items: [{ productId: 'prd_bookshelf', quantity: 1 }] });
    await sql.makeOverdue(lapsed.id); // no sweeper run
    const res = await api.createOrder({ email: ALICE, couponCode: 'FURNITURE20', items: [{ productId: 'prd_bookshelf', quantity: 1 }] });
    expect(res.status).toBe(201);
    expect((await sql.order(lapsed.id)).payment_status).toBe('expired');
    expect(await sql.stock('prd_bookshelf')).toBe(0);
  });

  it('the order list shows the effective status', async () => {
    const order = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] });
    await sql.makeOverdue(order.id);
    const list = (await app.inject({ method: 'GET', url: `/api/orders?email=${encodeURIComponent(ALICE)}` })).json();
    expect(list.orders[0]).toMatchObject({ id: order.id, paymentStatus: 'expired', orderStatus: 'cancelled', availableActions: [] });
  });
});

