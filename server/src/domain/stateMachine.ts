import { conflict } from './errors.js';

export const PAYMENT_STATUSES = [
  'pending', // created, waiting for payment
  'failed', // last attempt failed; can still be retried until the order expires
  'paid',
  'expired', // unpaid 10 minutes after creation (terminal)
  'refund_pending', // refund requested, being processed asynchronously
  'refunded', // terminal
  'refund_failed', // provider rejected the refund after all retries; the customer may request it again
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const ORDER_STATUSES = ['awaiting_payment', 'confirmed', 'cancelled', 'refunded'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

const TRANSITIONS: Record<PaymentStatus, readonly PaymentStatus[]> = {
  pending: ['paid', 'failed', 'expired'],
  failed: ['paid', 'failed', 'expired'],
  paid: ['refund_pending'],
  refund_pending: ['refunded', 'refund_failed'],
  refund_failed: ['refund_pending'],
  expired: [],
  refunded: [],
};

export function canTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: PaymentStatus, to: PaymentStatus): void {
  if (!canTransition(from, to)) {
    throw conflict('INVALID_STATE_TRANSITION', `Cannot change payment status from "${from}" to "${to}".`, { from, to });
  }
}

/**
 * The order status is derived from the payment status, so the two can never disagree.
 * A refund in progress (or one that failed) leaves the order "confirmed": the customer still owns the goods
 * until the money has actually been returned.
 */
export function orderStatusFor(payment: PaymentStatus): OrderStatus {
  switch (payment) {
    case 'pending':
    case 'failed':
      return 'awaiting_payment';
    case 'paid':
    case 'refund_pending':
    case 'refund_failed':
      return 'confirmed';
    case 'expired':
      return 'cancelled';
    case 'refunded':
      return 'refunded';
  }
}

export const UNPAID: readonly PaymentStatus[] = ['pending', 'failed'];

export type OrderAction = 'pay' | 'refund';

/** Actions the customer can take now. `pastExpiry` comes from the database clock. */
export function availableActions(payment: PaymentStatus, pastExpiry: boolean): OrderAction[] {
  if (UNPAID.includes(payment)) return pastExpiry ? [] : ['pay'];
  if (payment === 'paid' || payment === 'refund_failed') return ['refund'];
  return [];
}

/**
 * The status shown to clients. Between expires_at and the moment the expiry job/sweeper commits
 * (normally < 1 s, at worst one sweep interval) an unpaid order is reported as expired already.
 */
export function effectivePaymentStatus(payment: PaymentStatus, pastExpiry: boolean): PaymentStatus {
  return UNPAID.includes(payment) && pastExpiry ? 'expired' : payment;
}
