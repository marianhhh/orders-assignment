import { describe, expect, it } from 'vitest';
import { ALICE, BOB, setupTestContext } from '../helpers.js';

const { api, sql } = setupTestContext();

describe('payments', () => {
  it('a failed attempt keeps the order payable; a later success confirms it', async () => {
    const order = await api.placeOrder({ email: ALICE, couponCode: 'WELCOME10', items: [{ productId: 'prd_mug', quantity: 1 }] });

    const failed = await api.pay(order.id, 'failure');
    expect(failed.body).toMatchObject({ paymentStatus: 'failed', orderStatus: 'awaiting_payment', availableActions: ['pay'] });
    expect(await sql.coupon('cus_alice', 'WELCOME10')).toMatchObject({ status: 'reserved' });
    expect(await sql.outbox('emails')).toHaveLength(0);

    const paid = await api.pay(order.id, 'success');
    expect(paid.body).toMatchObject({ paymentStatus: 'paid', orderStatus: 'confirmed', availableActions: ['refund'] });
    expect(paid.body.payments.map((p: { outcome: string }) => p.outcome)).toEqual(['failed', 'succeeded']);
    expect(await sql.coupon('cus_alice', 'WELCOME10')).toMatchObject({ status: 'used' });
    expect((await sql.customer('cus_alice')).completed_orders_count).toBe(4);
  });

  it('a successful payment enqueues the confirmation email in the same transaction', async () => {
    const order = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] });
    const paid = await api.pay(order.id, 'success');
    expect(paid.body.notifications).toEqual([expect.objectContaining({ type: 'order_confirmation', status: 'pending' })]);
    const [job] = await sql.outbox('emails');
    expect(job).toMatchObject({ job_name: 'send-email', published_at: null });
    expect(job.job_id).toMatch(/^email-[0-9a-f-]{36}$/);
  });

  it('refuses payment once the 10-minute window has closed, even before the expiry job ran', async () => {
    const order = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 1 }] });
    await sql.makeOverdue(order.id);
    expect((await api.getOrder(order.id)).paymentStatus).toBe('expired'); // effective status
    const res = await api.pay(order.id, 'success');
    expect(res).toMatchObject({ status: 409, body: { code: 'ORDER_EXPIRED' } });
    expect((await sql.order(order.id)).payment_status).toBe('expired'); // and it was committed
    expect(await sql.stock('prd_oak_desk')).toBe(5);
  });

  it('refuses paying an already paid order', async () => {
    const order = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] });
    await api.pay(order.id, 'success');
    expect(await api.pay(order.id, 'success')).toMatchObject({ status: 409, body: { code: 'ORDER_NOT_PAYABLE' } });
    expect(await api.pay(order.id, 'failure')).toMatchObject({ status: 409 });
  });

  it('replays a retried payment and rejects reusing its key for another order', async () => {
    const a = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] });
    const b = await api.placeOrder({ email: BOB, items: [{ productId: 'prd_mug', quantity: 1 }] });
    const first = await api.pay(a.id, 'success', 'pay-key');
    const retry = await api.pay(a.id, 'success', 'pay-key');
    expect(retry.status).toBe(200);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.payments).toEqual(first.body.payments);
    expect(await api.pay(b.id, 'success', 'pay-key')).toMatchObject({ status: 422, body: { code: 'IDEMPOTENCY_KEY_REUSED' } });
  });

  it('returns 404 for an unknown order and 400 for a malformed id', async () => {
    expect((await api.pay('00000000-0000-0000-0000-000000000000', 'success')).status).toBe(404);
    expect((await api.pay('not-a-uuid', 'success')).status).toBe(400);
  });
});
