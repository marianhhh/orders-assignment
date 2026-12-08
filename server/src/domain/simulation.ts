/**
 * Deterministic failure injection for the simulated providers, so retries and dead-lettering can be demoed
 * without changing configuration: the plus-tag of the customer's email address selects the behaviour.
 *   emma+fail@example.com        → every email send fails
 *   finn+refundfail@example.ie   → every attempt of the first refund request fails (a re-request succeeds)
 */
export function emailTags(email: string): string[] {
  const local = email.toLowerCase().split('@')[0] ?? '';
  return local.split('+').slice(1);
}

export const forcesEmailFailure = (email: string) => emailTags(email).includes('fail');
export const forcesRefundFailure = (email: string) => emailTags(email).includes('refundfail');
