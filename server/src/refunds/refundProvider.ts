import { setTimeout as sleep } from 'node:timers/promises';
import { forcesRefundFailure } from '../domain/simulation.js';
import type { RefundProvider, RefundRequest } from '../orders/orderService.js';

/**
 * Simulated payment-provider refund API: a short delay, then success or an injected failure.
 * Like a real provider it de-duplicates by idempotency key: a repeated call returns the original refund.
 * (In-memory, so per process; a real provider keeps this server-side.)
 */
export class SimulatedRefundProvider implements RefundProvider {
  readonly completed = new Map<string, string>();
  calls = 0;

  constructor(
    private readonly failureRate = 0,
    private readonly latencyMs = 1_500,
    private readonly random: () => number = Math.random,
  ) {}

  async refund(req: RefundRequest) {
    this.calls++;
    const existing = this.completed.get(req.idempotencyKey);
    if (existing) return { providerRef: existing };
    await sleep(this.latencyMs);
    // `+refundfail` customers: the first refund request always fails, a re-request succeeds (demo of recovery).
    if ((forcesRefundFailure(req.customerEmail) && req.requestNumber === 1) || this.random() < this.failureRate) {
      throw new Error('Simulated provider error: refund temporarily declined');
    }
    const providerRef = `re_sim_${this.completed.size + 1}_${req.idempotencyKey.replaceAll('-', '').slice(0, 12)}`;
    this.completed.set(req.idempotencyKey, providerRef);
    return { providerRef };
  }
}
