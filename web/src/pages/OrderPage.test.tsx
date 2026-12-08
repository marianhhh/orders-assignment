// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Order } from '../api';
import { OrderPage } from './OrderPage';

const baseOrder: Order = {
  id: '11111111-1111-1111-1111-111111111111',
  number: 'FO-000042',
  customer: { id: 'cus_alice', name: 'Alice Thompson', email: 'alice@example.com' },
  deliveryCountry: 'GB',
  currency: 'GBP',
  vatRateBps: 2000,
  coupon: null,
  items: [{ productId: 'prd_mug', name: 'Stoneware Mug', category: null, unitPriceMinor: 899, quantity: 2, netMinor: 1798, discountMinor: 0, vatMinor: 360, totalMinor: 2158 }],
  totals: { subtotalMinor: 1798, discountMinor: 0, vatMinor: 360, totalMinor: 2158 },
  orderStatus: 'awaiting_payment',
  paymentStatus: 'pending',
  availableActions: ['pay'],
  expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
  paidAt: null, cancelledAt: null, refundedAt: null,
  createdAt: new Date().toISOString(),
  payments: [], refund: null, notifications: [],
  events: [{ type: 'order_created', data: {}, createdAt: new Date().toISOString() }],
};

function mockFetch(responses: Record<string, (init?: RequestInit) => unknown>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const key = `${init?.method ?? 'GET'} ${url}`;
    const handler = responses[key];
    if (!handler) return new Response(JSON.stringify({ code: 'NOT_MOCKED' }), { status: 500 });
    return new Response(JSON.stringify(handler(init)), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
  return calls;
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/orders/${baseOrder.id}`]}>
        <Routes><Route path="/orders/:id" element={<OrderPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('OrderPage', () => {
  it('renders server-computed totals and only the actions the API allows', async () => {
    mockFetch({ [`GET /api/orders/${baseOrder.id}`]: () => baseOrder });
    renderPage();
    expect(await screen.findByText('Order FO-000042')).toBeTruthy();
    expect(screen.getAllByText('£21.58').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /simulate success/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /refund/i })).toBeNull();
  });

  it('a paid order offers only the refund action', async () => {
    mockFetch({ [`GET /api/orders/${baseOrder.id}`]: () => ({ ...baseOrder, paymentStatus: 'paid', orderStatus: 'confirmed', availableActions: ['refund'] }) });
    renderPage();
    expect(await screen.findByRole('button', { name: /request full refund/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /simulate/i })).toBeNull();
  });

  it('sends an Idempotency-Key with a payment and shows the new state', async () => {
    const calls = mockFetch({
      [`GET /api/orders/${baseOrder.id}`]: () => baseOrder,
      [`POST /api/orders/${baseOrder.id}/payments`]: () => ({ ...baseOrder, paymentStatus: 'paid', orderStatus: 'confirmed', availableActions: ['refund'] }),
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /simulate success/i }));
    await waitFor(() => expect(screen.getAllByText('Paid').length).toBeGreaterThan(0));
    const payment = calls.find((c) => c.init?.method === 'POST')!;
    expect((payment.init!.headers as Record<string, string>)['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(payment.init!.body as string)).toEqual({ outcome: 'success' });
  });
});
