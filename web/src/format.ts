import type { OrderStatus, PaymentStatus } from './api';

export const money = (minor: number, currency: string) =>
  new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(minor / 100);

export const percent = (bps: number) => `${bps / 100}%`;

export const dateTime = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));

export const time = (iso: string) => new Intl.DateTimeFormat('en-GB', { timeStyle: 'medium' }).format(new Date(iso));

export const PAYMENT_LABEL: Record<PaymentStatus, string> = {
  pending: 'Awaiting payment',
  failed: 'Payment failed',
  paid: 'Paid',
  expired: 'Expired',
  refund_pending: 'Refund in progress',
  refunded: 'Refunded',
  refund_failed: 'Refund failed',
};

export const ORDER_LABEL: Record<OrderStatus, string> = {
  awaiting_payment: 'Awaiting payment',
  confirmed: 'Confirmed',
  cancelled: 'Cancelled',
  refunded: 'Refunded',
};

export const COUNTRY: Record<string, string> = { GB: 'United Kingdom', IE: 'Ireland' };

export const newKey = () => crypto.randomUUID();
