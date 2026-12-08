import { describe, expect, it } from 'vitest';
import { ALICE, BOB, CIARA, setupTestContext } from '../helpers.js';

const setupTestContextRef = setupTestContext();
const { api, sql, db } = setupTestContextRef;

describe('POST /api/orders: validation and business rules', () => {
  it('creates an order priced in the customer currency with VAT of the delivery country', async () => {
    const res = await api.createOrder({ email: BOB, items: [{ productId: 'prd_hdmi_cable', quantity: 2 }] });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      currency: 'EUR', deliveryCountry: 'IE', vatRateBps: 2300,
      totals: { subtotalMinor: 1898, discountMinor: 0, vatMinor: 437, totalMinor: 2335 }, // 1898 × 23% = 436.54
      paymentStatus: 'pending', orderStatus: 'awaiting_payment', availableActions: ['pay'],
    });
    expect(res.body.number).toMatch(/^FO-\d{6}$/);
  });

  it('VAT follows the delivery country, the price follows the order currency (IE customer paying in GBP)', async () => {
    const order = await api.placeOrder({ email: CIARA, items: [{ productId: 'prd_mug', quantity: 1 }] });
    expect(order).toMatchObject({ currency: 'GBP', vatRateBps: 2300, totals: { subtotalMinor: 899, vatMinor: 207 } });
  });

  it('rejects an unknown email and matches emails case-insensitively', async () => {
    const unknown = await api.createOrder({ email: 'nobody@example.com', items: [{ productId: 'prd_mug', quantity: 1 }] });
    expect(unknown).toMatchObject({ status: 404, body: { code: 'CUSTOMER_NOT_FOUND' } });
    expect(unknown.headers['content-type']).toContain('application/problem+json');

    const upper = await api.createOrder({ email: '  ALICE@Example.COM ', items: [{ productId: 'prd_mug', quantity: 1 }] });
    expect(upper.status).toBe(201);
  });

  it.each([
    [{ email: ALICE, items: [] }],
    [{ email: ALICE, items: [{ productId: 'prd_mug', quantity: 0 }] }],
    [{ email: ALICE, items: [{ productId: 'prd_mug', quantity: -5 }] }],
    [{ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1.5 }] }],
    [{ email: ALICE, items: [{ productId: 'prd_mug', quantity: 101 }] }],
    [{ email: 'not-an-email', items: [{ productId: 'prd_mug', quantity: 1 }] }],
  ])('rejects invalid input with 400 (%j)', async (body) => {
    const res = await api.createOrder(body);
    expect(res).toMatchObject({ status: 400, body: { code: 'VALIDATION_ERROR' } });
    expect(await sql.stock('prd_mug')).toBe(200);
  });

  it('rejects products without a price in the customer currency', async () => {
    const res = await api.createOrder({ email: BOB, items: [{ productId: 'prd_usb_hub', quantity: 1 }] });
    expect(res).toMatchObject({ status: 422, body: { code: 'PRODUCT_NOT_AVAILABLE_IN_CURRENCY' } });
    const gbp = await api.createOrder({ email: ALICE, items: [{ productId: 'prd_wool_rug', quantity: 1 }] });
    expect(gbp.body.code).toBe('PRODUCT_NOT_AVAILABLE_IN_CURRENCY');
  });

  it('rejects unknown products', async () => {
    const res = await api.createOrder({ email: ALICE, items: [{ productId: 'prd_nope', quantity: 1 }] });
    expect(res).toMatchObject({ status: 422, body: { code: 'PRODUCT_NOT_FOUND' } });
  });

  it('merges duplicate lines before checking limits', async () => {
    const order = await api.placeOrder({
      email: ALICE, items: [{ productId: 'prd_mug', quantity: 2 }, { productId: 'prd_mug', quantity: 3 }],
    });
    expect(order.items).toHaveLength(1);
    expect(order.items[0]!.quantity).toBe(5);
  });
});

describe('stock reservation', () => {
  it('reserves stock on creation', async () => {
    await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 2 }] });
    expect(await sql.stock('prd_oak_desk')).toBe(3);
  });

  it('refuses more than is in stock when back-orders are not allowed', async () => {
    const res = await api.createOrder({ email: ALICE, items: [{ productId: 'prd_keyboard', quantity: 1 }] });
    expect(res).toMatchObject({ status: 409, body: { code: 'INSUFFICIENT_STOCK', details: { available: 0 } } });
    const partial = await api.createOrder({ email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 6 }] });
    expect(partial.body.details).toMatchObject({ requested: 6, available: 5 });
  });

  it('allows back-orders when allowSellingWhenOutOfStock is set', async () => {
    await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_sofa', quantity: 2 }] });
    expect(await sql.stock('prd_sofa')).toBe(-2);
  });

  it('a failing line rolls back the whole order (no partial reservation)', async () => {
    const res = await api.createOrder({
      email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }, { productId: 'prd_keyboard', quantity: 1 }],
    });
    expect(res.status).toBe(409);
    expect(await sql.stock('prd_mug')).toBe(200);
    expect((await db.query('SELECT count(*) AS n FROM orders')).rows[0].n).toBe(0);
  });
});

describe('coupons', () => {
  it('applies a whole-order coupon and reserves it', async () => {
    const order = await api.placeOrder({
      email: ALICE, couponCode: 'welcome10', items: [{ productId: 'prd_mug', quantity: 1 }],
    });
    expect(order.coupon).toEqual({ code: 'WELCOME10', discountBps: 1000, category: null });
    expect(order.totals).toMatchObject({ subtotalMinor: 899, discountMinor: 90, vatMinor: 162, totalMinor: 971 });
    expect(await sql.coupon('cus_alice', 'WELCOME10')).toMatchObject({ status: 'reserved', reserved_order_id: order.id });
  });

  it('applies a category coupon to matching lines only', async () => {
    const order = await api.placeOrder({
      email: ALICE, couponCode: 'FURNITURE20',
      items: [{ productId: 'prd_oak_desk', quantity: 1 }, { productId: 'prd_headphones', quantity: 1 }],
    });
    const discounts = Object.fromEntries(order.items.map((i) => [i.productId, i.discountMinor]));
    expect(discounts).toEqual({ prd_oak_desk: 4980, prd_headphones: 0 });
  });

  it.each([
    ['another customer’s coupon', ALICE, 'TECH15', 'COUPON_NOT_FOUND'],
    ['an unknown code', ALICE, 'NOPE', 'COUPON_NOT_FOUND'],
    ['an expired coupon', ALICE, 'SUMMER50', 'COUPON_EXPIRED'],
    ['a category coupon without matching products', ALICE, 'FURNITURE20', 'COUPON_NOT_APPLICABLE'],
  ])('rejects %s', async (_label, email, couponCode, code) => {
    const res = await api.createOrder({ email, couponCode, items: [{ productId: 'prd_mug', quantity: 1 }] });
    expect(res).toMatchObject({ status: 422, body: { code } });
    expect(await sql.stock('prd_mug')).toBe(200);
  });

  it('is single-use: reserved by an unpaid order, unavailable to a second one', async () => {
    await api.placeOrder({ email: ALICE, couponCode: 'WELCOME10', items: [{ productId: 'prd_mug', quantity: 1 }] });
    const second = await api.createOrder({ email: ALICE, couponCode: 'WELCOME10', items: [{ productId: 'prd_mug', quantity: 1 }] });
    expect(second.body.code).toBe('COUPON_IN_USE');
  });

  it('accepts codes with dots and fractional percentages (SAVE12.5)', async () => {
    const order = await api.placeOrder({ email: BOB, couponCode: 'save12.5', items: [{ productId: 'prd_hdmi_cable', quantity: 1 }] });
    expect(order.items[0]).toMatchObject({ netMinor: 949, discountMinor: 119, vatMinor: 191, totalMinor: 1021 });
  });
});

describe('POST /api/orders/quote', () => {
  it('prices without reserving anything and reports a bad coupon without failing', async () => {
    const { app } = setupTestContextRef;
    const quote = await app.inject({
      method: 'POST', url: '/api/orders/quote',
      payload: { email: ALICE, couponCode: 'SUMMER50', items: [{ productId: 'prd_oak_desk', quantity: 1 }] },
    });
    expect(quote.statusCode).toBe(200);
    expect(quote.json()).toMatchObject({
      coupon: null, couponError: { code: 'COUPON_EXPIRED' }, totals: { subtotalMinor: 24900, totalMinor: 29880 },
    });
    expect(await sql.stock('prd_oak_desk')).toBe(5);
  });
});

describe('order snapshot', () => {
  it('is not affected by later product price changes', async () => {
    const order = await api.placeOrder({ email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] });
    await db.query(`UPDATE products SET price_gbp_minor = 99999, name = 'Renamed' WHERE id = 'prd_mug'`);
    const again = await api.getOrder(order.id);
    expect(again.items[0]).toMatchObject({ name: 'Stoneware Mug', unitPriceMinor: 899 });
    expect(again.totals).toEqual(order.totals);
  });
});

describe('Idempotency-Key on order creation', () => {
  const body = { email: ALICE, items: [{ productId: 'prd_mug', quantity: 1 }] };

  it('replays the original response for a retried request', async () => {
    const first = await api.createOrder(body, 'key-1');
    const retry = await api.createOrder(body, 'key-1');
    expect(retry.status).toBe(201);
    expect(retry.body.id).toBe(first.body.id);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(await sql.stock('prd_mug')).toBe(199);
  });

  it('executes concurrent duplicates once', async () => {
    const results = await Promise.all([1, 2, 3, 4].map(() => api.createOrder(body, 'key-2')));
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect(await sql.stock('prd_mug')).toBe(199);
  });

  it('refuses the same key with a different body', async () => {
    await api.createOrder(body, 'key-3');
    const other = await api.createOrder({ ...body, items: [{ productId: 'prd_mug', quantity: 2 }] }, 'key-3');
    expect(other).toMatchObject({ status: 422, body: { code: 'IDEMPOTENCY_KEY_REUSED' } });
  });

  it('does not store failed attempts, so the client can retry with the same key', async () => {
    const failed = await api.createOrder({ ...body, items: [{ productId: 'prd_keyboard', quantity: 1 }] }, 'key-4');
    expect(failed.status).toBe(409);
    await db.query(`UPDATE products SET in_stock = 1 WHERE id = 'prd_keyboard'`);
    const retry = await api.createOrder({ ...body, items: [{ productId: 'prd_keyboard', quantity: 1 }] }, 'key-4');
    expect(retry.status).toBe(201);
  });
});
