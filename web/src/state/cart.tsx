import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

export type Cart = Record<string, number>; // productId → quantity

interface CartState {
  cart: Cart;
  count: number;
  setQuantity: (productId: string, quantity: number) => void;
  add: (productId: string, quantity?: number) => void;
  remove: (productId: string) => void;
  clear: () => void;
}

const Ctx = createContext<CartState | null>(null);
const STORAGE_KEY = 'fena.cart';
export const MAX_QTY = 100;

export function CartProvider({ children }: { children: ReactNode }) {
  const [cart, setCart] = useState<Cart>(() => {
    // Stored data is untrusted: keep only whole quantities in 1..MAX_QTY.
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Record<string, unknown>;
      return Object.fromEntries(
        Object.entries(raw).filter(([, q]) => Number.isInteger(q) && (q as number) >= 1 && (q as number) <= MAX_QTY),
      ) as Cart;
    } catch {
      return {};
    }
  });
  useEffect(() => localStorage.setItem(STORAGE_KEY, JSON.stringify(cart)), [cart]);

  const value = useMemo<CartState>(() => {
    const update = (productId: string, fn: (current: number) => number) =>
      setCart((c) => {
        const next = { ...c };
        const q = Math.min(MAX_QTY, Math.max(0, Math.floor(fn(c[productId] ?? 0) || 0)));
        if (q === 0) delete next[productId];
        else next[productId] = q;
        return next;
      });
    const setQuantity = (productId: string, quantity: number) => update(productId, () => quantity);
    return {
      cart,
      count: Object.values(cart).reduce((a, b) => a + b, 0),
      setQuantity,
      add: (productId, quantity = 1) => update(productId, (current) => current + quantity),
      remove: (productId) => setQuantity(productId, 0),
      clear: () => setCart({}),
    };
  }, [cart]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useCart() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useCart outside CartProvider');
  return ctx;
}
