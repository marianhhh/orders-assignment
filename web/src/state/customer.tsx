import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { api, type Customer } from '../api';

/**
 * Authentication is out of scope: the customer identifies by email (as required when ordering), remembered
 * in localStorage. Anyone who knows an email can act as that customer: see Known limitations.
 */
interface CustomerState {
  email: string | null;
  customer: Customer | undefined;
  isLoading: boolean;
  error: Error | null;
  setEmail: (email: string | null) => void;
}

const Ctx = createContext<CustomerState | null>(null);
const STORAGE_KEY = 'fena.customerEmail';

export function CustomerProvider({ children }: { children: ReactNode }) {
  const [email, setEmailState] = useState<string | null>(() => localStorage.getItem(STORAGE_KEY));
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['customer', email],
    queryFn: () => api.lookupCustomer(email!),
    enabled: !!email,
    retry: false,
  });
  const setEmail = useCallback(
    (next: string | null) => {
      const value = next?.trim().toLowerCase() || null;
      if (value) localStorage.setItem(STORAGE_KEY, value);
      else localStorage.removeItem(STORAGE_KEY);
      setEmailState(value);
      void queryClient.invalidateQueries({ queryKey: ['orders'] });
    },
    [queryClient],
  );
  return (
    <Ctx.Provider value={{ email, customer: query.data, isLoading: query.isLoading, error: query.error, setEmail }}>
      {children}
    </Ctx.Provider>
  );
}

export function useCustomer() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useCustomer outside CustomerProvider');
  return ctx;
}
