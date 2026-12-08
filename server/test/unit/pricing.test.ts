import { describe, expect, it } from 'vitest';
import { applyBps, VAT_RATE_BPS } from '../../src/domain/money.js';
import { priceOrder, type PricingLineInput } from '../../src/domain/pricing.js';

const line = (over: Partial<PricingLineInput> = {}): PricingLineInput => ({
  productId: 'p1',
  name: 'P1',
  category: 'furniture',
  unitPriceMinor: 10_000,
  quantity: 1,
  ...over,
});

describe('applyBps (half-up rounding in minor units)', () => {
  it.each([
    [799, 2300, 184], // 183.77 → 184
    [1, 2000, 0], // 0.2 → 0
    [5, 1000, 1], // 0.5 → 1 (half-up)
    [25, 2000, 5],
    [0, 2300, 0],
  ])('%i × %i bps = %i', (amount, bps, expected) => {
    expect(applyBps(amount, bps)).toBe(expected);
  });

  it('rejects negative or fractional amounts', () => {
    expect(() => applyBps(-1, 2000)).toThrow(RangeError);
    expect(() => applyBps(1.5, 2000)).toThrow(RangeError);
  });
});

describe('priceOrder', () => {
  it('applies UK VAT at 20% and Irish VAT at 23%', () => {
    expect(priceOrder([line()], VAT_RATE_BPS.GB)).toMatchObject({
      subtotalMinor: 10_000, discountMinor: 0, vatMinor: 2_000, totalMinor: 12_000,
    });
    expect(priceOrder([line()], VAT_RATE_BPS.IE)).toMatchObject({ vatMinor: 2_300, totalMinor: 12_300 });
  });

  it('multiplies by quantity and sums lines', () => {
    const r = priceOrder([line({ quantity: 3 }), line({ productId: 'p2', unitPriceMinor: 799, quantity: 2 })], 2000);
    expect(r.subtotalMinor).toBe(30_000 + 1_598);
    expect(r.vatMinor).toBe(6_000 + 320); // 1598 × 20% = 319.6 → 320
    expect(r.totalMinor).toBe(r.subtotalMinor + r.vatMinor);
  });

  it('applies the discount before VAT', () => {
    const r = priceOrder([line()], 2000, { code: 'X', discountBps: 1000, category: null });
    expect(r).toMatchObject({ subtotalMinor: 10_000, discountMinor: 1_000, vatMinor: 1_800, totalMinor: 10_800 });
  });

  it('applies a category coupon only to lines of that category', () => {
    const r = priceOrder(
      [line({ category: 'furniture' }), line({ productId: 'p2', category: 'electronics' }), line({ productId: 'p3', category: null })],
      2000,
      { code: 'F20', discountBps: 2000, category: 'furniture' },
    );
    expect(r.lines.map((l) => l.discountMinor)).toEqual([2_000, 0, 0]);
    expect(r.discountMinor).toBe(2_000);
  });

  it('applies a whole-order coupon (category null) to every line, including uncategorised products', () => {
    const r = priceOrder([line({ category: 'electronics' }), line({ productId: 'p2', category: null })], 2000, {
      code: 'ALL', discountBps: 1250, category: null,
    });
    expect(r.lines.map((l) => l.discountMinor)).toEqual([1_250, 1_250]);
  });

  it('handles fractional percentages with half-up rounding per line', () => {
    // 12.5% of 949 = 118.625 → 119; VAT 23% of 830 = 190.9 → 191
    const r = priceOrder([line({ unitPriceMinor: 949 })], 2300, { code: 'S', discountBps: 1250, category: null });
    expect(r.lines[0]).toMatchObject({ netMinor: 949, discountMinor: 119, vatMinor: 191, totalMinor: 1_021 });
  });

  it('a 100% coupon yields a zero total and never a negative amount', () => {
    const r = priceOrder([line()], 2300, { code: 'FREE', discountBps: 10_000, category: null });
    expect(r).toMatchObject({ discountMinor: 10_000, vatMinor: 0, totalMinor: 0 });
  });

  it('totals always reconcile with line values', () => {
    const lines = [7, 13, 999, 12_345].map((p, i) => line({ productId: `p${i}`, unitPriceMinor: p, quantity: i + 1 }));
    const r = priceOrder(lines, 2300, { code: 'S', discountBps: 1250, category: null });
    expect(r.totalMinor).toBe(r.subtotalMinor - r.discountMinor + r.vatMinor);
    expect(r.totalMinor).toBe(r.lines.reduce((s, l) => s + l.totalMinor, 0));
  });

  it('rounds per line by design: line-level results can differ from rounding the order total once', () => {
    // three 5p lines at 10%: per line round(0.5) = 1 each → 3p; order-level round(1.5) would give 2p
    const lines = ['a', 'b', 'c'].map((id) => line({ productId: id, unitPriceMinor: 5 }));
    const r = priceOrder(lines, 0, { code: 'T', discountBps: 1000, category: null });
    expect(r.discountMinor).toBe(3);
    expect(applyBps(r.subtotalMinor, 1000)).toBe(2);
  });
});
