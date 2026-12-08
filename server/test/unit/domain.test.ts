import { describe, expect, it } from 'vitest';
import { checkCouponEligibility, type CouponState } from '../../src/domain/coupons.js';
import { forcesEmailFailure, forcesRefundFailure } from '../../src/domain/simulation.js';
import {
  availableActions, canTransition, effectivePaymentStatus, orderStatusFor, PAYMENT_STATUSES, type PaymentStatus,
} from '../../src/domain/stateMachine.js';

describe('coupon eligibility', () => {
  const coupon = (over: Partial<CouponState> = {}): CouponState => ({
    code: 'C', discountBps: 1000, category: null, expired: false, status: 'available', ...over,
  });

  it('accepts an available whole-order coupon', () => {
    expect(checkCouponEligibility(coupon(), ['electronics', null])).toBeNull();
  });
  it('rejects expired, used and reserved coupons', () => {
    expect(checkCouponEligibility(coupon({ expired: true }), ['furniture'])).toBe('COUPON_EXPIRED');
    expect(checkCouponEligibility(coupon({ status: 'used' }), ['furniture'])).toBe('COUPON_ALREADY_USED');
    expect(checkCouponEligibility(coupon({ status: 'reserved' }), ['furniture'])).toBe('COUPON_IN_USE');
  });
  it('with no lines only the coupon state is checked (the API requires at least one line)', () => {
    expect(checkCouponEligibility(coupon({ category: 'furniture' }), [])).toBeNull();
    expect(checkCouponEligibility(coupon({ expired: true }), [])).toBe('COUPON_EXPIRED');
  });
  it('rejects a category coupon when no line matches', () => {
    expect(checkCouponEligibility(coupon({ category: 'furniture' }), ['electronics', null])).toBe('COUPON_NOT_APPLICABLE');
    expect(checkCouponEligibility(coupon({ category: 'furniture' }), ['electronics', 'furniture'])).toBeNull();
  });
});

describe('payment state machine', () => {
  const allowed: [PaymentStatus, PaymentStatus][] = [
    ['pending', 'paid'], ['pending', 'failed'], ['pending', 'expired'],
    ['failed', 'paid'], ['failed', 'failed'], ['failed', 'expired'],
    ['paid', 'refund_pending'],
    ['refund_pending', 'refunded'], ['refund_pending', 'refund_failed'],
    ['refund_failed', 'refund_pending'],
  ];

  it('allows exactly the documented transitions', () => {
    for (const from of PAYMENT_STATUSES) {
      for (const to of PAYMENT_STATUSES) {
        const expected = allowed.some(([f, t]) => f === from && t === to);
        expect(canTransition(from, to), `${from} → ${to}`).toBe(expected);
      }
    }
  });

  it('derives the order status', () => {
    expect(orderStatusFor('pending')).toBe('awaiting_payment');
    expect(orderStatusFor('failed')).toBe('awaiting_payment');
    expect(orderStatusFor('paid')).toBe('confirmed');
    expect(orderStatusFor('refund_pending')).toBe('confirmed');
    expect(orderStatusFor('refund_failed')).toBe('confirmed');
    expect(orderStatusFor('expired')).toBe('cancelled');
    expect(orderStatusFor('refunded')).toBe('refunded');
  });

  it('exposes available actions', () => {
    expect(availableActions('pending', false)).toEqual(['pay']);
    expect(availableActions('failed', false)).toEqual(['pay']);
    expect(availableActions('pending', true)).toEqual([]);
    expect(availableActions('paid', false)).toEqual(['refund']);
    expect(availableActions('refund_failed', false)).toEqual(['refund']);
    expect(availableActions('refund_pending', false)).toEqual([]);
    expect(availableActions('expired', true)).toEqual([]);
  });

  it('reports unpaid orders past expiry as expired before the sweeper commits', () => {
    expect(effectivePaymentStatus('pending', true)).toBe('expired');
    expect(effectivePaymentStatus('failed', true)).toBe('expired');
    expect(effectivePaymentStatus('paid', true)).toBe('paid');
  });
});

describe('failure simulation tags', () => {
  it('matches exact plus-tags only', () => {
    expect(forcesEmailFailure('emma+fail@example.com')).toBe(true);
    expect(forcesEmailFailure('finn+refundfail@example.ie')).toBe(false);
    expect(forcesEmailFailure('failure@example.com')).toBe(false);
    expect(forcesRefundFailure('finn+refundfail@example.ie')).toBe(true);
    expect(forcesRefundFailure('emma+fail@example.com')).toBe(false);
  });
});
