import { createHash } from 'node:crypto';
import type { Tx } from '../db/pool.js';
import { AppError, unprocessable } from '../domain/errors.js';

export interface HttpResult {
  status: number;
  body: unknown;
  replayed?: boolean;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Idempotency-Key support, executed inside the business transaction:
 *  1. INSERT the key first. A concurrent request with the same key blocks on the primary key until the first
 *     transaction ends, then sees the committed row and replays its response (no double execution).
 *  2. Same key with a different request (body or target order) → 422.
 *  3. The response is stored in the same transaction as the business change. If the operation throws,
 *     everything rolls back, the key included, so the client may retry.
 */
export async function idempotent(
  tx: Tx,
  scope: string,
  key: string | undefined,
  request: unknown,
  run: () => Promise<HttpResult>,
): Promise<HttpResult> {
  if (!key) return run();
  const hash = createHash('sha256').update(stableStringify(request)).digest('hex');
  const claimed = await tx.query(
    `INSERT INTO idempotency_keys (scope, key, request_hash) VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING RETURNING key`,
    [scope, key, hash],
  );
  if (claimed.rowCount === 0) {
    const { rows } = await tx.query<{ request_hash: string; status_code: number | null; response_body: unknown }>(
      'SELECT request_hash, status_code, response_body FROM idempotency_keys WHERE scope = $1 AND key = $2',
      [scope, key],
    );
    const row = rows[0]!;
    if (row.request_hash !== hash) {
      throw unprocessable('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different request.');
    }
    if (row.status_code === null) throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', 'The original request is still in progress.');
    return { status: row.status_code, body: row.response_body, replayed: true };
  }
  const result = await run();
  await tx.query('UPDATE idempotency_keys SET status_code = $3, response_body = $4 WHERE scope = $1 AND key = $2', [
    scope, key, result.status, JSON.stringify(result.body),
  ]);
  return result;
}

export function problem(status: number, code: string, title: string, details?: Record<string, unknown>) {
  return {
    type: `https://docs.fena-orders.local/problems/${code.toLowerCase().replaceAll('_', '-')}`,
    title,
    status,
    code,
    ...(details ? { details } : {}),
  };
}
