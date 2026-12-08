import { NavLink, Route, Routes } from 'react-router-dom';
import { CheckoutPage } from './pages/CheckoutPage';
import { OrderPage } from './pages/OrderPage';
import { OrdersPage } from './pages/OrdersPage';
import { ShopPage } from './pages/ShopPage';
import { useCart } from './state/cart';
import { useCustomer } from './state/customer';

function Header() {
  const { customer, setEmail } = useCustomer();
  const { count } = useCart();
  return (
    <header className="header">
      <div className="header-inner">
        <NavLink to="/" className="brand">Fena Shop</NavLink>
        <nav className="nav">
          <NavLink to="/" end>Shop</NavLink>
          <NavLink to="/checkout">Cart{count > 0 && <span className="pill">{count}</span>}</NavLink>
          <NavLink to="/orders">Orders</NavLink>
        </nav>
        {customer && (
          <div className="who">
            <span title="Demo: identified by email, no authentication">
              {customer.name} · {customer.orderCurrency}
            </span>
            <button className="link" onClick={() => setEmail(null)}>Switch</button>
          </div>
        )}
      </div>
    </header>
  );
}

export function App() {
  return (
    <>
      <Header />
      <main className="main">
        <Routes>
          <Route path="/" element={<ShopPage />} />
          <Route path="/checkout" element={<CheckoutPage />} />
          <Route path="/orders" element={<OrdersPage />} />
          <Route path="/orders/:id" element={<OrderPage />} />
          <Route path="*" element={<p>Page not found.</p>} />
        </Routes>
      </main>
      <footer className="footer muted small">Demo application: customers identify by email only (no authentication). Payments, refunds and emails are simulated.</footer>
    </>
  );
}
