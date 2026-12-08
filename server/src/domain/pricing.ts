import { applyBps, type Category } from './money.js';

export interface PricingLineInput {
  productId: string;
  name: string;
  category: Category | null;
  unitPriceMinor: number; // excl. VAT, in the order currency
  quantity: number;
}

export interface PricingCoupon {
  code: string;
  discountBps: number;
  category: Category | null; // null = applies to every line
}

export interface PricedLine extends PricingLineInput {
  netMinor: number;
  discountMinor: number;
  vatMinor: number;
  totalMinor: number;
}

export interface PricedOrder {
  lines: PricedLine[];
  vatRateBps: number;
  subtotalMinor: number; // Σ net, excl. VAT, before discount
  discountMinor: number;
  vatMinor: number;
  totalMinor: number; // amount payable
}

export function couponAppliesTo(coupon: PricingCoupon, category: Category | null): boolean {
  return coupon.category === null || coupon.category === category;
}

/**
 * Prices an order line by line:
 *   net = unit × qty
 *   discount = round(net × coupon%)   (only lines the coupon applies to)
 *   vat = round((net − discount) × VAT%)   ← discount is applied before VAT
 *   total = net − discount + vat
 * Rounding is half-up per line; order totals are sums of line values, so they always reconcile.
 */
export function priceOrder(lines: PricingLineInput[], vatRateBps: number, coupon?: PricingCoupon): PricedOrder {
  const priced = lines.map((line): PricedLine => {
    const netMinor = line.unitPriceMinor * line.quantity;
    const discountMinor = coupon && couponAppliesTo(coupon, line.category) ? applyBps(netMinor, coupon.discountBps) : 0;
    const vatMinor = applyBps(netMinor - discountMinor, vatRateBps);
    return { ...line, netMinor, discountMinor, vatMinor, totalMinor: netMinor - discountMinor + vatMinor };
  });
  const sum = (pick: (l: PricedLine) => number) => priced.reduce((acc, l) => acc + pick(l), 0);
  return {
    lines: priced,
    vatRateBps,
    subtotalMinor: sum((l) => l.netMinor),
    discountMinor: sum((l) => l.discountMinor),
    vatMinor: sum((l) => l.vatMinor),
    totalMinor: sum((l) => l.totalMinor),
  };
}
