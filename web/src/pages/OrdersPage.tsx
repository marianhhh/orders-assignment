import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { ErrorBox, IdentifyForm, OrderBadge, PaymentBadge } from '../components/ui';
import { dateTime, money } from '../format';
import { useCustomer } from '../state/customer';

const PAGE = 10;

export function OrdersPage() {
  const { customer, email } = useCustomer();
  const [page, setPage] = useState(0);
  useEffect(() => setPage(0), [email]);
  const orders = useQuery({
    queryKey: ['orders', email, page],
    queryFn: () => api.listOrders(email!, PAGE, page * PAGE),
    enabled: !!customer,
    placeholderData: keepPreviousData,
    // Refresh while something can still change on its own (expiry, refunds).
    refetchInterval: (query) =>
      query.state.data?.orders.some((o) => ['pending', 'failed', 'refund_pending'].includes(o.paymentStatus)) ? 5_000 : false,
  });

  if (!customer) {
    return (
      <section className="card narrow">
        <h1>Your orders</h1>
        <IdentifyForm />
      </section>
    );
  }

  const data = orders.data;
  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE)) : 1;

  return (
    <section className="card">
      <h1>Your orders</h1>
      <ErrorBox error={orders.error} />
      {data && data.orders.length === 0 && (
        <p className="muted">
          No orders yet. <Link to="/">Start shopping</Link>
        </p>
      )}
      {data && data.orders.length > 0 && (
        <table className="orders">
          <thead>
            <tr><th>Order</th><th>Placed</th><th>Items</th><th className="num">Total</th><th>Order</th><th>Payment</th><th /></tr>
          </thead>
          <tbody>
            {data.orders.map((o) => (
              <tr key={o.id}>
                <td data-label="Order"><Link to={`/orders/${o.id}`}><strong>{o.number}</strong></Link></td>
                <td data-label="Placed">{dateTime(o.createdAt)}</td>
                <td data-label="Items">{o.itemCount}</td>
                <td data-label="Total" className="num">{money(o.totalMinor, o.currency)}</td>
                <td data-label="Order"><OrderBadge status={o.orderStatus} /></td>
                <td data-label="Payment"><PaymentBadge status={o.paymentStatus} /></td>
                <td>
                  <Link to={`/orders/${o.id}`} className="btn btn-small">
                    {o.availableActions.includes('pay') ? 'Pay' : o.availableActions.includes('refund') ? 'Manage' : 'View'}
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {pages > 1 && (
        <nav className="pager" aria-label="Pagination">
          <button className="btn btn-small" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
          <span className="muted">Page {page + 1} of {pages}</span>
          <button className="btn btn-small" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>Next</button>
        </nav>
      )}
    </section>
  );
}
