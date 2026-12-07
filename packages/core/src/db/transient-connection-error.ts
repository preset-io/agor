/**
 * Transient database connection failures.
 *
 * A dropped PostgreSQL socket (proxy idle cut, restart, failover) surfaces from
 * postgres.js as `code: 'CONNECTION_CLOSED'` with a message such as
 * `write CONNECTION_CLOSED host:5432`. postgres.js drops the dead connection
 * from its pool and opens a fresh one for the next query, so only the
 * operation that hit the dead socket is lost. Errors also cross process
 * boundaries as plain messages (Feathers errors). Only native database
 * messages are recognized; persisted diagnostic strings are not retry verdicts.
 */

import { DrizzleQueryError } from 'drizzle-orm';

export const TRANSIENT_DB_CONNECTION_ERROR_REASON = 'transient_database_connection';

const SOCKET_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE']);

const TRANSIENT_CODES = new Set([
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
  'CONNECT_TIMEOUT',
  // PostgreSQL admin_shutdown, crash_shutdown, cannot_connect_now.
  '57P01',
  '57P02',
  '57P03',
]);

const TRANSIENT_MESSAGE =
  /^(?:(?:write|read|connect) )?(?:CONNECTION_CLOSED|CONNECTION_ENDED|CONNECTION_DESTROYED|CONNECT_TIMEOUT)\b|^connection terminated unexpectedly$/i;

/** True for a dropped or refused database connection anywhere in the bounded `cause` chain. */
export function isTransientDbConnectionError(error: unknown): boolean {
  if (typeof error === 'string') return TRANSIENT_MESSAGE.test(error);
  const seen = new Set<object>();
  let current = error;
  let databaseQuery = false;
  for (let depth = 0; depth < 8; depth++) {
    if (typeof current !== 'object' || current === null || seen.has(current)) return false;
    seen.add(current);
    const record = current as {
      code?: unknown;
      className?: unknown;
      data?: { reason?: unknown };
      message?: unknown;
      cause?: unknown;
      query?: unknown;
      parameters?: unknown;
    };
    if (
      record.code === 503 &&
      record.className === 'unavailable' &&
      record.data?.reason === TRANSIENT_DB_CONNECTION_ERROR_REASON
    )
      return true;
    databaseQuery ||=
      current instanceof DrizzleQueryError ||
      (typeof record.query === 'string' && Array.isArray(record.parameters));
    if (
      typeof record.code === 'string' &&
      (TRANSIENT_CODES.has(record.code) ||
        /^08[A-Z0-9]{3}$/.test(record.code) ||
        (databaseQuery && SOCKET_CODES.has(record.code)))
    ) {
      return true;
    }
    // Query wrappers include SQL parameters in their message. Only their cause
    // is evidence of a connection error, never arbitrary prompt/query text.
    if (
      !record.cause &&
      typeof record.message === 'string' &&
      TRANSIENT_MESSAGE.test(record.message)
    )
      return true;
    current = record.cause;
  }
  return false;
}

export interface TransientDbRetryOptions {
  /** Total attempts including the first. Defaults to 4. */
  attempts?: number;
  /** First backoff delay in ms; doubles per retry. Defaults to 250. */
  baseDelayMs?: number;
  /** Veto a retry, e.g. once a side effect that must not repeat happened. */
  shouldRetry?: (error: unknown) => boolean;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Run `operation`, repeating it with exponential backoff while it fails with a
 * transient connection error. Only wrap operations that are safe to repeat.
 */
export async function retryOnTransientDbError<T>(
  operation: () => Promise<T>,
  options: TransientDbRetryOptions = {}
): Promise<T> {
  const attempts = options.attempts ?? 4;
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (
        attempt >= attempts ||
        !isTransientDbConnectionError(error) ||
        options.shouldRetry?.(error) === false
      ) {
        throw error;
      }
      await sleep((options.baseDelayMs ?? 250) * 2 ** (attempt - 1));
    }
  }
}
