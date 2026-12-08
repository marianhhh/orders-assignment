import type { Category } from './money.js';
import { couponAppliesTo, type PricingCoupon } from './pricing.js';

export interface CouponState extends PricingCoupon {
  expired: boolean;
  status: 'available' | 'reserved' | 'used';
}

export type CouponIneligibility = 'COUPON_EXPIRED' | 'COUPON_ALREADY_USED' | 'COUPON_IN_USE' | 'COUPON_NOT_APPLICABLE';

export const COUPON_MESSAGES: Record<CouponIneligibility, string> = {
  COUPON_EXPIRED: 'This coupon has expired.',
  COUPON_ALREADY_USED: 'This coupon has already been used.',
  COUPON_IN_USE: 'This coupon is already applied to another unpaid order.',
  COUPON_NOT_APPLICABLE: 'This coupon does not apply to any product in the order.',
};

/**
 * A coupon (already known to belong to the customer) is eligible when it is not expired, not used or
 * reserved by another order, and applies to at least one line (category null = whole order).
 */
export function checkCouponEligibility(
  coupon: CouponState,
  lineCategories: (Category | null)[],
): CouponIneligibility | null {
  if (coupon.expired) return 'COUPON_EXPIRED';
  if (coupon.status === 'used') return 'COUPON_ALREADY_USED';
  if (coupon.status === 'reserved') return 'COUPON_IN_USE';
  if (lineCategories.length > 0 && !lineCategories.some((c) => couponAppliesTo(coupon, c))) {
    return 'COUPON_NOT_APPLICABLE';
  }
  return null;
}
