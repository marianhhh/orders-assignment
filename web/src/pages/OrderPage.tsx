import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, ApiError, type Order } from '../api';
import { Countdown, ErrorBox, OrderBadge, PaymentBadge } from '../components/ui';
import { COUNTRY, dateTime, money, newKey, percent, time } from '../format';

const EVENT_LABEL: Record<string, string> = {
  order_created: 'Order placed',
  payment_failed: 'Payment attempt failed',
  payment_succeeded: 'Payment received',
  order_expired: 'Order expired (not paid in time)',
  refund_requested: 'Refund requested',
  refund_succeeded: 'Refund completed',
  refund_failed: 'Refund failed',
  email_sent: 'Email sent',
  email_failed: 'Email could not be delivered',
};

const NOTIFICATION_LABEL: Record<string, string> = {
  order_confirmation: 'Order confirmation',
  refund_confirmation: 'Refund confirmation',
};

/** Poll only while something is happening in the background. */
function pollInterval(order: Order | undefined): number | false {
  if (!order) return false;
  if (order.paymentStatus === 'refund_pending' || order.notifications.some((n) => n.status === 'pending')) return 1_500;
  if (order.paymentStatus === 'pending' || order.paymentStatus === 'failed') return 10_000; // e.g. paid in another tab
  return false;
}

/**
 * An idempotency key per user intent: kept while the action is being (re)tried, so a retry after a timeout
 * cannot execute twice, and renewed once the action has completed.
 */
function useIntentKey() {
  const key = useRef(newKey());
  return { get: () => key.current, renew: () => (key.current = newKey()) };
}

export function OrderPage() {
  const { id = '' } = useParams();
  const queryClient = useQueryClient();
  const order = useQuery({
    queryKey: ['order', id],
    queryFn: () => api.order(id),
    refetchInterval: (query) => pollInterval(query.state.data),
  });
  const [failureReason, setFailureReason] = useState('card_declined');
  // Separate intents → separate keys (a "fail" retried as "success" must not reuse the key).
  const payKeys = { success: useIntentKey(), failure: useIntentKey() };
  const refundKey = useIntentKey();
  // Once the server has answered (anything but a network error), the next click is a new intent.
  const renewIfAnswered = (key: { renew: () => void }) => (err: unknown) => {
    if (!(err instanceof ApiError) || err.status !== 0) key.renew();
  };

  const onSettled = (data: Order | undefined) => {
    if (data) queryClient.setQueryData(['order', id], data);
    else void order.refetch(); // e.g. 409: show the real current state
    void queryClient.invalidateQueries({ queryKey: ['orders'] });
    void queryClient.invalidateQueries({ queryKey: ['customer'] }); // coupon used / released
    void queryClient.invalidateQueries({ queryKey: ['products'] });
  };
  const pay = useMutation({
    mutationFn: (outcome: 'success' | 'failure') =>
      api.pay(id, outcome, payKeys[outcome].get(), outcome === 'failure' ? failureReason : undefined),
    onSuccess: (_data, outcome) => payKeys[outcome].renew(),
    onError: (err, outcome) => renewIfAnswered(payKeys[outcome])(err),
    onSettled,
  });
  const refund = useMutation({
    mutationFn: () => api.refund(id, refundKey.get()),
    onSuccess: () => refundKey.renew(),
    onError: renewIfAnswered(refundKey),
    onSettled,
  });

  if (order.isLoading) return <p className="muted">Loading order…</p>;
  if (!order.data) return <ErrorBox error={order.error ?? new Error('Order not found.')} />;
  const o = order.data;
  const m = (minor: number) => money(minor, o.currency);
  const busy = pay.isPending || refund.isPending;
  const unpaid = o.paymentStatus === 'pending' || o.paymentStatus === 'failed';

  return (
    <div className="order">
      <section className="card">
        <p className="small"><Link to="/orders">← All orders</Link></p>
        <div className="order-head">
          <div>
            <h1>Order {o.number}</h1>
            <p className="muted small">
              Placed {dateTime(o.createdAt)} · {o.customer.name} ({o.customer.email}) · delivery to {COUNTRY[o.deliveryCountry]}
            </p>
          </div>
          <div className="badges">
            <span><span className="badge-label">Order</span><OrderBadge status={o.orderStatus} /></span>
            <span><span className="badge-label">Payment</span><PaymentBadge status={o.paymentStatus} /></span>
          </div>
        </div>

        {unpaid && o.availableActions.includes('pay') && (
          <div className="alert alert-warn">
            Pay within <Countdown until={o.expiresAt} onElapsed={() => void order.refetch()} /> or the order is cancelled
            and the items are released.
          </div>
        )}

        {o.availableActions.length > 0 && (
          <div className="actions">
            {o.availableActions.includes('pay') && (
              <>
                <button className="btn btn-primary" disabled={busy} onClick={() => pay.mutate('success')}>
                  {pay.isPending && pay.variables === 'success' ? 'Processing…' : `Pay ${m(o.totals.totalMinor)} (simulate success)`}
                </button>
                <span className="fail-group">
                  <select aria-label="Failure reason" value={failureReason} onChange={(e) => { setFailureReason(e.target.value); payKeys.failure.renew(); }} disabled={busy}>
                    <option value="card_declined">Card declined</option>
                    <option value="insufficient_funds">Insufficient funds</option>
                    <option value="authentication_failed">3-D Secure failed</option>
                  </select>
                  <button className="btn btn-danger" disabled={busy} onClick={() => pay.mutate('failure')}>
                    {pay.isPending && pay.variables === 'failure' ? 'Processing…' : 'Simulate failed payment'}
                  </button>
                </span>
              </>
            )}
            {o.availableActions.includes('refund') && (
              <button className="btn" disabled={busy} onClick={() => refund.mutate()}>
                {refund.isPending ? 'Requesting…' : o.paymentStatus === 'refund_failed' ? 'Retry full refund' : 'Request full refund'}
              </button>
            )}
          </div>
        )}
        <ErrorBox error={pay.error ?? refund.error} />
      </section>

      <section className="card">
        <h2>Items</h2>
        <table className="lines">
          <thead>
            <tr><th>Product</th><th className="num">Qty</th><th className="num">Unit (excl. VAT)</th><th className="num">Discount</th><th className="num">VAT</th><th className="num">Total</th></tr>
          </thead>
          <tbody>
            {o.items.map((i) => (
              <tr key={i.productId}>
                <td data-label="Product">{i.name}</td>
                <td data-label="Qty" className="num">{i.quantity}</td>
                <td data-label="Unit (excl. VAT)" className="num">{m(i.unitPriceMinor)}</td>
                <td data-label="Discount" className="num">{i.discountMinor ? `−${m(i.discountMinor)}` : '—'}</td>
                <td data-label="VAT" className="num">{m(i.vatMinor)}</td>
                <td data-label="Total" className="num">{m(i.totalMinor)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <dl className="totals">
          <dt>Subtotal (excl. VAT)</dt><dd>{m(o.totals.subtotalMinor)}</dd>
          {o.coupon && (<><dt>Discount {o.coupon.code} ({percent(o.coupon.discountBps)}{o.coupon.category ? ` on ${o.coupon.category}` : ''})</dt><dd>−{m(o.totals.discountMinor)}</dd></>)}
          <dt>VAT {percent(o.vatRateBps)}</dt><dd>{m(o.totals.vatMinor)}</dd>
          <dt className="total">Total {o.paymentStatus === 'refunded' ? 'refunded' : unpaid ? 'payable' : 'paid'}</dt><dd className="total">{m(o.totals.totalMinor)}</dd>
        </dl>
      </section>

      <div className="columns">
        <section className="card">
          <h2>Payments</h2>
          {o.payments.length === 0 ? <p className="muted">No payment attempts yet.</p> : (
            <ul className="plain">
              {o.payments.map((p) => (
                <li key={p.id}>
                  <span className={p.outcome === 'succeeded' ? 'ok' : 'danger'}>{p.outcome === 'succeeded' ? '✓ Succeeded' : '✗ Failed'}</span>
                  {p.failureReason && <span className="muted"> · {p.failureReason.replaceAll('_', ' ')}</span>}
                  <span className="muted small"> · {time(p.createdAt)}</span>
                </li>
              ))}
            </ul>
          )}
          {o.refund && (
            <>
              <h3>Refund</h3>
              <p>
                {m(o.refund.amountMinor)} · <strong>{o.refund.status}</strong>
                {o.refund.requestCount > 1 && <span className="muted"> · request {o.refund.requestCount}</span>}
                {o.refund.attempts > 0 && <span className="muted"> · {o.refund.attempts} provider attempt(s)</span>}
              </p>
              {o.refund.lastError && <p className="small field-error">{o.refund.lastError}</p>}
            </>
          )}
          <h3>Emails</h3>
          {o.notifications.length === 0 ? <p className="muted small">The confirmation email is sent after payment.</p> : (
            <ul className="plain">
              {o.notifications.map((n) => (
                <li key={n.type}>
                  {NOTIFICATION_LABEL[n.type] ?? n.type}:{' '}
                  <strong className={n.status === 'sent' ? 'ok' : n.status === 'failed' ? 'danger' : ''}>
                    {n.status === 'pending' ? (n.attempts > 0 ? `retrying (attempt ${n.attempts} failed)` : 'queued') : n.status}
                  </strong>
                  {n.lastError && <div className="muted small">{n.lastError}</div>}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="card">
          <h2>Timeline</h2>
          <ol className="timeline">
            {o.events.map((e, idx) => (
              <li key={idx}>
                <span className="muted small">{time(e.createdAt)}</span> {EVENT_LABEL[e.type] ?? e.type}
              </li>
            ))}
          </ol>
        </section>
      </div>
    </div>
  );
}
