import { describe, expect, it } from 'vitest';
import { createHandlers } from '../../src/jobs/handlers.js';
import { FileEmailProvider } from '../../src/notifications/emailProvider.js';
import { processRefund } from '../../src/orders/orderService.js';
import { SimulatedRefundProvider } from '../../src/refunds/refundProvider.js';
import { ALICE, FINN, setupTestContext } from '../helpers.js';

const { api, sql, db } = setupTestContext();

const refundJob = (payload: { refundId: string; requestCount: number }, attemptsMade: number, attempts = 3) => ({
  name: 'process-refund',
  data: payload,
  attemptsMade,
  opts: { attempts },
});

async function paidOrder(email = ALICE) {
  const order = await api.placeOrder({ email, items: [{ productId: 'prd_oak_desk', quantity: 1 }] });
  await api.pay(order.id, 'success');
  return order;
}

const lastRefundJob = async () => {
  const jobs = await sql.outbox('refunds');
  return jobs[jobs.length - 1];
};

describe('refunds', () => {
  it('only a paid order can be refunded', async () => {
    const order = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] });
    expect(await api.refund(order.id)).toMatchObject({ status: 409, body: { code: 'REFUND_NOT_ALLOWED' } });
  });

  it('paid → refund_pending (202) → refunded asynchronously, with a refund email; stock is not restocked', async () => {
    const order = await paidOrder();
    const res = await api.refund(order.id);
    expect(res).toMatchObject({ status: 202, body: { paymentStatus: 'refund_pending', orderStatus: 'confirmed', availableActions: [] } });
    expect(res.body.refund).toMatchObject({ status: 'pending', amountMinor: order.totals.totalMinor });

    const job = await lastRefundJob();
    expect(job.job_id).toMatch(/^refund-[0-9a-f-]{36}-1$/);
    expect(await processRefund(db, new SimulatedRefundProvider(0, 0), job.payload.refundId, 1)).toBe('refunded');

    const after = await api.getOrder(order.id);
    expect(after).toMatchObject({ paymentStatus: 'refunded', orderStatus: 'refunded', refund: { status: 'succeeded' } });
    expect(after.notifications.map((n) => n.type)).toEqual(['order_confirmation', 'refund_confirmation']);
    expect(await sql.stock('prd_oak_desk')).toBe(4);
    expect((await sql.customer('cus_alice')).completed_orders_count).toBe(4);
    expect(await api.refund(order.id)).toMatchObject({ status: 409 }); // only once
  });

  it('a duplicate refund request is rejected while one is in progress', async () => {
    const order = await paidOrder();
    await api.refund(order.id);
    expect(await api.refund(order.id)).toMatchObject({ status: 409, body: { code: 'REFUND_NOT_ALLOWED' } });
    expect(await sql.outbox('refunds')).toHaveLength(1);
  });

  it('refund_failed after the last retry, then a re-request is a new job with a new provider key and succeeds', async () => {
    const order = await paidOrder(FINN); // +refundfail → the provider always declines
    await api.refund(order.id);
    const first = await lastRefundJob();
    const handlers = createHandlers({
      db, emailProvider: new FileEmailProvider('/dev/null/never'), refundProvider: new SimulatedRefundProvider(0, 0),
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(handlers.refunds(refundJob(first.payload, attempt))).rejects.toThrow('declined');
    }
    const failed = await api.getOrder(order.id);
    expect(failed).toMatchObject({ paymentStatus: 'refund_failed', orderStatus: 'confirmed', availableActions: ['refund'] });
    expect(failed.refund).toMatchObject({ status: 'failed', attempts: 3 });

    // Customer asks again; this time the provider accepts.
    await db.query(`UPDATE orders SET customer_email = 'finn@example.ie' WHERE id = $1`, [order.id]);
    expect((await api.refund(order.id)).status).toBe(202);
    const second = await lastRefundJob();
    expect(second.job_id).not.toBe(first.job_id);
    expect(second.payload).toMatchObject({ refundId: first.payload.refundId, requestCount: 2 });

    // A late duplicate of the old job must not touch the new request.
    expect(await handlers.refunds(refundJob(first.payload, 0))).toBe('noop');
    const provider = new SimulatedRefundProvider(0, 0);
    expect(await processRefund(db, provider, second.payload.refundId, 2)).toBe('refunded');
    expect((await api.getOrder(order.id)).paymentStatus).toBe('refunded');
  });

  it('a retry after a crash between provider success and commit does not refund twice', async () => {
    const provider = new SimulatedRefundProvider(0, 0);
    const key = 'refund-id-1';
    const a = await provider.refund({ idempotencyKey: key, amountMinor: 100, currency: 'GBP', customerEmail: ALICE });
    const b = await provider.refund({ idempotencyKey: key, amountMinor: 100, currency: 'GBP', customerEmail: ALICE });
    expect(b.providerRef).toBe(a.providerRef);
    expect(provider.completed.size).toBe(1);
  });
});
