import { UnrecoverableError } from 'bullmq';
import { describe, expect, it } from 'vitest';
import { createHandlers } from '../../src/jobs/handlers.js';
import { FileEmailProvider, type EmailMessage, type EmailProvider } from '../../src/notifications/emailProvider.js';
import { sendNotification } from '../../src/notifications/notificationService.js';
import { SimulatedRefundProvider } from '../../src/refunds/refundProvider.js';
import { ALICE, EMMA, setupTestContext } from '../helpers.js';

const { api, db } = setupTestContext();

/** Fails the first `failures` sends, then records deliveries. */
class FlakyProvider implements EmailProvider {
  sent: EmailMessage[] = [];
  constructor(private failures: number) {}
  async send(message: EmailMessage) {
    if (this.failures-- > 0) throw new Error('451 temporary failure');
    this.sent.push(message);
  }
}

/** A BullMQ-like job: attemptsMade = previous failed attempts. */
const job = (notificationId: string, attemptsMade: number, attempts = 5) => ({
  name: 'send-email',
  data: { notificationId },
  attemptsMade,
  opts: { attempts },
});

async function paidOrder(email = ALICE) {
  const order = await api.placeOrder({ email, items: [{ productId: 'prd_mug', quantity: 2 }] });
  await api.pay(order.id, 'success');
  const { rows } = await db.query(`SELECT id FROM notifications WHERE order_id = $1`, [order.id]);
  return { order, notificationId: rows[0].id as string };
}

describe('confirmation email', () => {
  it('a temporary failure is retried and then delivered, with order details', async () => {
    const provider = new FlakyProvider(2);
    const handlers = createHandlers({ db, emailProvider: provider, refundProvider: new SimulatedRefundProvider(0, 0) });
    const { order, notificationId } = await paidOrder();

    await expect(handlers.emails(job(notificationId, 0))).rejects.toThrow('451');
    await expect(handlers.emails(job(notificationId, 1))).rejects.toThrow('451');
    await expect(handlers.emails(job(notificationId, 2))).resolves.toBe('sent');

    const after = await api.getOrder(order.id);
    expect(after.notifications[0]).toMatchObject({ status: 'sent', attempts: 3, lastError: null });
    expect(after.events.map((e) => e.type)).toContain('email_sent');
    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0]).toMatchObject({ to: ALICE, subject: `Order ${order.number} confirmed`, idempotencyKey: notificationId });
    expect(provider.sent[0]!.html).toContain('Stoneware Mug');
    expect(provider.sent[0]!.text).toContain('Total paid: £21.58'); // 1798 + 20% VAT
  });

  it('gives up after the last attempt: notification failed, payment and order untouched', async () => {
    const handlers = createHandlers({
      db, emailProvider: new FileEmailProvider('/dev/null/never', 0), refundProvider: new SimulatedRefundProvider(0, 0),
    });
    const { order, notificationId } = await paidOrder(EMMA); // +fail → always a temporary failure
    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(handlers.emails(job(notificationId, attempt))).rejects.toThrow('Simulated temporary failure');
    }
    const after = await api.getOrder(order.id);
    expect(after).toMatchObject({ paymentStatus: 'paid', orderStatus: 'confirmed' });
    expect(after.notifications[0]).toMatchObject({ status: 'failed', attempts: 5 });
    expect(after.events.map((e) => e.type)).toContain('email_failed');
  });

  it('a permanent failure (+bounce) is not retried and is marked failed at once', async () => {
    await db.query(`UPDATE customers SET email = 'alice+bounce@example.com' WHERE id = 'cus_alice'`);
    const handlers = createHandlers({
      db, emailProvider: new FileEmailProvider('/dev/null/never', 0), refundProvider: new SimulatedRefundProvider(0, 0),
    });
    const { order, notificationId } = await paidOrder('alice+bounce@example.com');
    await expect(handlers.emails(job(notificationId, 0))).rejects.toBeInstanceOf(UnrecoverableError);
    expect((await api.getOrder(order.id)).notifications[0]).toMatchObject({ status: 'failed', attempts: 1 });
  });

  it('is idempotent: a duplicate job does not send twice', async () => {
    const provider = new FlakyProvider(0);
    const { notificationId } = await paidOrder();
    expect(await sendNotification(db, provider, notificationId)).toBe('sent');
    expect(await sendNotification(db, provider, notificationId)).toBe('noop');
    expect(provider.sent).toHaveLength(1);
  });

  it('paying is not blocked by email delivery: the payment response returns before any send', async () => {
    const order = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] });
    const res = await api.pay(order.id, 'success');
    expect(res.status).toBe(200);
    expect(res.body.notifications[0]).toMatchObject({ status: 'pending', attempts: 0 });
  });
});
