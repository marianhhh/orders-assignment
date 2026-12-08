import { useEffect, useRef, useState, type FormEvent } from 'react';
import { serverNow, type OrderStatus, type PaymentStatus } from '../api';
import { ORDER_LABEL, PAYMENT_LABEL } from '../format';
import { useCustomer } from '../state/customer';

const TONE: Record<PaymentStatus | OrderStatus, string> = {
  pending: 'warn', failed: 'danger', paid: 'ok', expired: 'muted', refund_pending: 'info', refunded: 'muted',
  refund_failed: 'danger', awaiting_payment: 'warn', confirmed: 'ok', cancelled: 'muted',
};

export function PaymentBadge({ status }: { status: PaymentStatus }) {
  return <span className={`badge badge-${TONE[status]}`}>{PAYMENT_LABEL[status]}</span>;
}

export function OrderBadge({ status }: { status: OrderStatus }) {
  return <span className={`badge badge-${TONE[status]}`}>{ORDER_LABEL[status]}</span>;
}

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <div className="alert alert-error" role="alert">
      {error instanceof Error ? error.message : String(error)}
    </div>
  );
}

/** Display-only countdown; expiry itself is enforced by the server, not the browser. */
export function Countdown({ until, onElapsed }: { until: string; onElapsed?: () => void }) {
  const target = new Date(until).getTime();
  const [now, setNow] = useState(serverNow);
  useEffect(() => {
    const t = setInterval(() => setNow(serverNow()), 1000);
    return () => clearInterval(t);
  }, []);
  const left = Math.max(0, Math.round((target - now) / 1000));
  // Fire once per deadline, whatever the parent passes as callback identity.
  const callback = useRef(onElapsed);
  callback.current = onElapsed;
  const fired = useRef(false);
  useEffect(() => {
    if (left === 0 && !fired.current) {
      fired.current = true;
      callback.current?.();
    }
  }, [left]);
  const mm = String(Math.floor(left / 60)).padStart(2, '0');
  const ss = String(left % 60).padStart(2, '0');
  return (
    <span className={`countdown ${left < 60 ? 'countdown-urgent' : ''}`} aria-live="off">
      {mm}:{ss}
    </span>
  );
}

const DEMO_CUSTOMERS = [
  ['alice@example.com', 'GB · GBP · coupons'],
  ['bob@example.ie', 'IE · EUR · coupons'],
  ['ciara@example.ie', 'IE · GBP'],
  ['daniel@example.co.uk', 'GB · EUR'],
  ['emma+fail@example.com', 'emails always fail'],
  ['finn+refundfail@example.ie', 'first refund fails'],
] as const;

export function IdentifyForm({ compact = false }: { compact?: boolean }) {
  const { setEmail, error, email } = useCustomer();
  const [value, setValue] = useState(email ?? '');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (value.trim()) setEmail(value);
  };
  return (
    <div className="identify">
      <form onSubmit={submit} className="row">
        <label className="grow">
          <span className="label">Your email address</span>
          <input type="email" required autoComplete="email" value={value} onChange={(e) => setValue(e.target.value)} placeholder="you@example.com" />
        </label>
        <button type="submit" className="btn btn-primary">Continue</button>
      </form>
      {error && <ErrorBox error={error} />}
      {!compact && (
        <details className="demo">
          <summary>Demo customers</summary>
          <ul>
            {DEMO_CUSTOMERS.map(([demoEmail, note]) => (
              <li key={demoEmail}>
                <button type="button" className="link" onClick={() => { setValue(demoEmail); setEmail(demoEmail); }}>
                  {demoEmail}
                </button>{' '}
                <span className="muted">{note}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/**
 * Typed values are committed on blur/Enter, so clearing the field to type a new number does not remove the item.
 * Removing happens with "−" at 1 (or an explicit Remove button).
 */
export function QuantityInput({ value, onChange, max = 100, label }: { value: number; onChange: (n: number) => void; max?: number; label: string }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = () => {
    const n = Number(draft);
    if (Number.isInteger(n) && n >= 1) onChange(Math.min(n, max));
    else setDraft(String(value));
  };
  return (
    <div className="qty" role="group" aria-label={label}>
      <button type="button" className="btn btn-icon" onClick={() => onChange(value - 1)} aria-label={value === 1 ? 'Remove' : 'Decrease'}>−</button>
      <input
        type="number" inputMode="numeric" min={1} max={max} value={draft} aria-label="Quantity"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && commit()}
      />
      <button type="button" className="btn btn-icon" onClick={() => onChange(value + 1)} disabled={value >= max} aria-label="Increase">+</button>
    </div>
  );
}
