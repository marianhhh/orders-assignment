import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, ApiError, type Quote } from '../api';
import { ErrorBox, IdentifyForm, QuantityInput } from '../components/ui';
import { COUNTRY, money, newKey, percent } from '../format';
import { useCart } from '../state/cart';
import { useCustomer } from '../state/customer';

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function CheckoutPage() {
  const { customer, email } = useCustomer();
  const { cart, setQuantity, remove, clear } = useCart();
  const products = useQuery({
    queryKey: ['products', customer?.orderCurrency],
    queryFn: () => api.products(customer?.orderCurrency),
    enabled: !!customer,
  });
  const nameOf = (id: string) => products.data?.find((p) => p.id === id)?.name ?? id;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [couponCode, setCouponCode] = useState('');

  const items = useMemo(() => Object.entries(cart).map(([productId, quantity]) => ({ productId, quantity })), [cart]);
  const input = useMemo(
    () => ({ email: email ?? '', items, couponCode: couponCode.trim() || undefined }),
    [email, items, couponCode],
  );
  const debounced = useDebounced(input, 300);

  // All prices come from the server: the UI never does price arithmetic.
  const quote = useQuery({
    queryKey: ['quote', debounced],
    queryFn: () => api.quote(debounced),
    enabled: !!customer && debounced.items.length > 0,
    placeholderData: keepPreviousData,
    retry: false,
  });

  // One idempotency key per distinct order attempt (memoised on the request): a double click or a retry after a
  // network error re-uses it; a changed cart or coupon is a new intent and gets a new key.
  // The order is placed with exactly the request whose quote is on screen (`debounced`), never a newer one.
  const idempotencyKey = useMemo(() => newKey(), [debounced]);
  const quoteIsCurrent = input === debounced && !quote.isFetching;
  const place = useMutation({
    mutationFn: () => api.createOrder(debounced, idempotencyKey),
    onSuccess: (order) => {
      // Stock and coupon reservations changed.
      void queryClient.invalidateQueries({ queryKey: ['products'] });
      void queryClient.invalidateQueries({ queryKey: ['customer'] });
      void queryClient.invalidateQueries({ queryKey: ['orders'] });
      clear();
      navigate(`/orders/${order.id}`);
    },
  });

  if (!customer) {
    return (
      <section className="card narrow">
        <h1>Checkout</h1>
        <p className="muted">Enter the email address of your account to place the order.</p>
        <IdentifyForm />
      </section>
    );
  }
  if (items.length === 0) {
    return (
      <section className="card narrow">
        <h1>Your cart is empty</h1>
        <Link to="/" className="btn">Browse products</Link>
      </section>
    );
  }

  const q: Quote | undefined = quote.isError ? undefined : quote.data;
  // A line-level problem (not sold in this currency, out of stock, deleted) names the product: show it on the line.
  const quoteError = quote.error instanceof ApiError ? quote.error : null;
  const problemFor = (productId: string) => {
    if (!quoteError) return null;
    const ids = (quoteError.details?.productIds as string[] | undefined) ?? [quoteError.details?.productId];
    return ids.includes(productId) ? quoteError.message : null;
  };
  const usableCoupons = customer.coupons.filter((c) => c.usable);

  return (
    <div className="checkout">
      <section className="card">
        <h1>Checkout</h1>
        <p className="muted small">
          Ordering as <strong>{customer.email}</strong> · delivery to {COUNTRY[customer.deliveryCountry]} · prices in {customer.orderCurrency}
        </p>

        <table className="lines">
          <thead>
            <tr><th>Product</th><th>Qty</th><th className="num">Unit (excl. VAT)</th><th className="num">Discount</th><th className="num">Total incl. VAT</th><th /></tr>
          </thead>
          <tbody>
            {items.map(({ productId, quantity }) => {
              const line = q?.items.find((l) => l.productId === productId);
              const problem = problemFor(productId);
              return (
                <tr key={productId} className={problem ? 'row-problem' : undefined}>
                  <td data-label="Product">
                    {line?.name ?? nameOf(productId)}
                    {problem && <div className="field-error small">{problem}</div>}
                  </td>
                  <td data-label="Qty">
                    <QuantityInput label="Quantity" value={quantity} onChange={(n) => setQuantity(productId, n)} />
                  </td>
                  <td data-label="Unit (excl. VAT)" className="num">{line && q ? money(line.unitPriceMinor, q.currency) : '…'}</td>
                  <td data-label="Discount" className="num">{line && q && line.discountMinor ? `−${money(line.discountMinor, q.currency)}` : '—'}</td>
                  <td data-label="Total incl. VAT" className="num">{line && q ? money(line.totalMinor, q.currency) : '…'}</td>
                  <td><button type="button" className="link" onClick={() => remove(productId)}>Remove</button></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <aside className="card summary">
        <h2>Discount coupon</h2>
        {usableCoupons.length > 0 && (
          <div className="chips">
            {usableCoupons.map((c) => (
              <button
                key={c.code} type="button" className={`chip ${couponCode.toLowerCase() === c.code.toLowerCase() ? 'chip-on' : ''}`}
                onClick={() => setCouponCode(couponCode.toLowerCase() === c.code.toLowerCase() ? '' : c.code)}
              >
                {c.code} · {percent(c.discountBps)} {c.category ? `on ${c.category}` : 'off everything'}
              </button>
            ))}
          </div>
        )}
        <label>
          <span className="label">Coupon code</span>
          <input value={couponCode} onChange={(e) => setCouponCode(e.target.value)} placeholder="Optional" autoCapitalize="characters" />
        </label>
        {q?.couponError && <p className="field-error" role="alert">{q.couponError.message}</p>}
        {q?.coupon && <p className="field-ok">Coupon {q.coupon.code} applied.</p>}

        <h2>Summary</h2>
        {quoteError && !items.some((i) => problemFor(i.productId)) && <ErrorBox error={quoteError} />}
        {q && (
          <dl className="totals">
            <dt>Subtotal (excl. VAT)</dt><dd>{money(q.totals.subtotalMinor, q.currency)}</dd>
            {q.totals.discountMinor > 0 && (<><dt>Discount</dt><dd>−{money(q.totals.discountMinor, q.currency)}</dd></>)}
            <dt>VAT {percent(q.vatRateBps)} ({COUNTRY[q.deliveryCountry]})</dt><dd>{money(q.totals.vatMinor, q.currency)}</dd>
            <dt className="total">Total payable</dt><dd className="total">{money(q.totals.totalMinor, q.currency)}</dd>
          </dl>
        )}
        <ErrorBox error={place.error} />
        <button
          className="btn btn-primary btn-block"
          disabled={place.isPending || !q || !!q.couponError || !quoteIsCurrent}
          onClick={() => place.mutate()}
        >
          {place.isPending ? 'Placing order…' : 'Place order'}
        </button>
        <p className="muted small">After placing the order you have 10 minutes to pay; stock and coupon are reserved meanwhile.</p>
      </aside>
    </div>
  );
}
