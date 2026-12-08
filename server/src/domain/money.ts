export type Currency = 'GBP' | 'EUR';
export type Country = 'GB' | 'IE';
export type Category = 'furniture' | 'electronics';

/** Standard VAT rates in basis points (20% = 2000). Snapshotted onto each order. */
export const VAT_RATE_BPS: Record<Country, number> = { GB: 2000, IE: 2300 };

export const SUPPORTED_COUNTRIES = Object.keys(VAT_RATE_BPS) as Country[];

/**
 * amount × rate, rounded half-up to a whole minor unit. Integer arithmetic only.
 * Inputs are non-negative and bounded (qty ≤ 100, prices are int4), so the product stays far below 2^53.
 */
export function applyBps(amountMinor: number, bps: number): number {
  if (!Number.isInteger(amountMinor) || amountMinor < 0) throw new RangeError(`invalid amount ${amountMinor}`);
  if (!Number.isInteger(bps) || bps < 0) throw new RangeError(`invalid rate ${bps}`);
  return Math.floor((amountMinor * bps + 5_000) / 10_000);
}
