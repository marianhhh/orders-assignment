import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type Category, type Product } from '../api';
import { ErrorBox, IdentifyForm, QuantityInput } from '../components/ui';
import { money } from '../format';
import { useCart } from '../state/cart';
import { useCustomer } from '../state/customer';

const AVAILABILITY: Record<Product['availability'], string> = {
  in_stock: 'In stock',
  low_stock: 'Low stock',
  backorder: 'Made to order',
  out_of_stock: 'Out of stock',
};

export function ShopPage() {
  const { customer } = useCustomer();
  const currency = customer?.orderCurrency;
  const products = useQuery({ queryKey: ['products', currency], queryFn: () => api.products(currency) });
  const [category, setCategory] = useState<Category | 'all'>('all');
  const { cart, add, setQuantity, count } = useCart();

  const visible = (products.data ?? []).filter((p) => category === 'all' || p.category === category);

  return (
    <div className="stack">
      {!customer && (
        <section className="card">
          <h2>Who is shopping?</h2>
          <p className="muted">Prices and VAT depend on your account’s currency and delivery country.</p>
          <IdentifyForm />
        </section>
      )}

      <div className="toolbar">
        <div className="chips" role="group" aria-label="Category">
          {(['all', 'furniture', 'electronics', null] as const).map((c) => (
            <button key={String(c)} aria-pressed={category === c} className={`chip ${category === c ? 'chip-on' : ''}`} onClick={() => setCategory(c)}>
              {c === null ? 'Other' : c === 'all' ? 'All' : c[0]!.toUpperCase() + c.slice(1)}
            </button>
          ))}
        </div>
        {count > 0 && <Link to="/checkout" className="btn btn-primary">Checkout ({count})</Link>}
      </div>

      <ErrorBox error={products.error} />
      {products.isLoading && <p className="muted">Loading products…</p>}

      <ul className="grid">
        {visible.map((p) => {
          const inCart = cart[p.id] ?? 0;
          const sellable = p.availability !== 'out_of_stock' && (p.purchasable ?? true);
          const max = p.availability === 'backorder' ? 100 : Math.min(100, p.inStock);
          return (
            <li key={p.id} className="card product">
              <div className="product-head">
                <h3>{p.name}</h3>
                {p.category && <span className="tag">{p.category}</span>}
              </div>
              <p className="muted small">{p.shortDescription}</p>
              <div className="product-foot">
                <div>
                  {currency ? (
                    p.priceMinor != null ? (
                      <strong>{money(p.priceMinor, currency)}</strong>
                    ) : (
                      <span className="muted">Not sold in {currency}</span>
                    )
                  ) : (
                    <strong>
                      {[p.priceList.gbpMinor != null && money(p.priceList.gbpMinor, 'GBP'), p.priceList.eurMinor != null && money(p.priceList.eurMinor, 'EUR')]
                        .filter(Boolean)
                        .join(' / ')}
                    </strong>
                  )}
                  <span className="muted small"> excl. VAT</span>
                  {inCart > 0 && !sellable && <div className="small field-error">In your cart, but unavailable: remove it at checkout.</div>}
                  <div className={`stock stock-${p.availability}`}>{AVAILABILITY[p.availability]}</div>
                </div>
                {customer &&
                  sellable &&
                  (inCart > 0 ? (
                    <QuantityInput label={`Quantity of ${p.name}`} value={inCart} max={max} onChange={(n) => setQuantity(p.id, Math.min(n, max))} />
                  ) : (
                    <button className="btn" onClick={() => add(p.id)}>Add to cart</button>
                  ))}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
