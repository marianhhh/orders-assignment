// Typed client for the Orders API. Types mirror server/src/orders/orderRepository.ts.

export type Currency = 'GBP' | 'EUR';
export type Category = 'furniture' | 'electronics' | null;
export type PaymentStatus = 'pending' | 'failed' | 'paid' | 'expired' | 'refund_pending' | 'refunded' | 'refund_failed';
export type OrderStatus = 'awaiting_payment' | 'confirmed' | 'cancelled' | 'refunded';
export type OrderAction = 'pay' | 'refund';

export interface Product {
  id: string;
  name: string;
  shortDescription: string;
  category: Category;
  inStock: number;
  availability: 'in_stock' | 'low_stock' | 'backorder' | 'out_of_stock';
  priceList: { gbpMinor?: number; eurMinor?: number };
  currency?: Currency;
  priceMinor?: number | null;
  purchasable?: boolean;
}

export interface Coupon {
  code: string;
  discountBps: number;
  category: Category;
  expired: boolean;
  status: 'available' | 'reserved' | 'used';
  usable: boolean;
}

export interface Customer {
  id: string;
  name: string;
  email: string;
  deliveryCountry: 'GB' | 'IE';
  orderCurrency: Currency;
  vatRateBps: number;
  coupons: Coupon[];
}

export interface PricedLine {
  productId: string;
  name: string;
  category: Category;
  unitPriceMinor: number;
  quantity: number;
  netMinor: number;
  discountMinor: number;
  vatMinor: number;
  totalMinor: number;
}

export interface Totals {
  subtotalMinor: number;
  discountMinor: number;
  vatMinor: number;
  totalMinor: number;
}

export interface Quote {
  currency: Currency;
  deliveryCountry: 'GB' | 'IE';
  vatRateBps: number;
  coupon: { code: string; discountBps: number; category: Category } | null;
  couponError: { code: string; message: string } | null;
  items: PricedLine[];
  totals: Totals;
}

export interface Order {
  id: string;
  number: string;
  customer: { id: string; name: string; email: string };
  deliveryCountry: 'GB' | 'IE';
  currency: Currency;
  vatRateBps: number;
  coupon: { code: string; discountBps: number; category: Category } | null;
  items: PricedLine[];
  totals: Totals;
  orderStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  availableActions: OrderAction[];
  expiresAt: string;
  paidAt: string | null;
  cancelledAt: string | null;
  refundedAt: string | null;
  createdAt: string;
  payments: { id: string; outcome: 'succeeded' | 'failed'; failureReason: string | null; createdAt: string }[];
  refund: { status: 'pending' | 'succeeded' | 'failed'; amountMinor: number; requestCount: number; attempts: number; lastError: string | null; requestedAt: string; completedAt: string | null } | null;
  notifications: { type: string; recipient: string; status: 'pending' | 'sent' | 'failed'; attempts: number; lastError: string | null; sentAt: string | null }[];
  events: { type: string; data: Record<string, unknown>; createdAt: string }[];
}

export interface OrderSummary {
  id: string;
  number: string;
  createdAt: string;
  currency: Currency;
  totalMinor: number;
  itemCount: number;
  orderStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  availableActions: OrderAction[];
  expiresAt: string;
}

export interface OrderInput {
  email: string;
  items: { productId: string; quantity: number }[];
  couponCode?: string;
}

/** RFC 7807 problem returned by the API. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/**
 * Server clock minus client clock, learned from the HTTP Date header, so countdowns follow the server's
 * notion of time even when the device clock is wrong (second precision is enough for a display).
 */
let clockOffsetMs = 0;
export const serverNow = () => Date.now() + clockOffsetMs;

async function request<T>(method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', 'Cannot reach the server. Check your connection and try again.');
  }
  const serverDate = Date.parse(res.headers.get('date') ?? '');
  if (!Number.isNaN(serverDate)) clockOffsetMs = serverDate - Date.now();
  const data = res.status === 204 ? undefined : await res.json().catch(() => undefined);
  if (!res.ok) {
    const issues = (data?.details?.issues as { message: string }[] | undefined)?.map((i) => i.message).join(' ');
    throw new ApiError(res.status, data?.code ?? 'HTTP_ERROR', issues || data?.title || `Request failed (${res.status})`, data?.details);
  }
  return data as T;
}

const q = (params: Record<string, string | number | undefined>) =>
  new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString();

export const api = {
  lookupCustomer: (email: string) => request<Customer>('GET', `/customers/lookup?${q({ email })}`),
  products: (currency?: Currency) => request<Product[]>('GET', `/products?${q({ currency })}`),
  quote: (input: OrderInput) => request<Quote>('POST', '/orders/quote', input),
  createOrder: (input: OrderInput, key: string) => request<Order>('POST', '/orders', input, key),
  listOrders: (email: string, limit: number, offset: number) =>
    request<{ orders: OrderSummary[]; total: number }>('GET', `/orders?${q({ email, limit, offset })}`),
  order: (id: string) => request<Order>('GET', `/orders/${id}`),
  pay: (id: string, outcome: 'success' | 'failure', key: string, failureReason?: string) =>
    request<Order>('POST', `/orders/${id}/payments`, { outcome, failureReason }, key),
  refund: (id: string, key: string) => request<Order>('POST', `/orders/${id}/refund`, undefined, key),
};
