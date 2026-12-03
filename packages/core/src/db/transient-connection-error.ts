import { isIP } from 'node:net';
import { getDatabaseUrl } from './client';

/**
 * Transient database connection failures.
 *
 * A dropped PostgreSQL socket (proxy idle cut, server restart, failover,
 * `idle_in_transaction_session_timeout`) surfaces from postgres.js as an error
 * whose `code` is `CONNECTION_CLOSED` / `CONNECTION_ENDED` /
 * `CONNECTION_DESTROYED` and whose message is e.g.
 * `write CONNECTION_CLOSED host:5432`. postgres.js drops the dead connection
 * from its pool and opens a fresh one for the next query, so the pool recovers
 * on its own; the operation that hit the dead socket is the only casualty and
 * is safe to repeat when the caller's operation is idempotent.
 *
 * Errors also cross process boundaries as plain messages (Feathers errors seen
 * by the executor, `Task.error_message`), so a bare string is classified by
 * its message as well.
 */

type ErrorRecord = Record<string, unknown>;

const TRANSIENT_CONNECTION_CODES = new Set([
  // postgres.js connection lifecycle codes.
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
  'CONNECT_TIMEOUT',
  // PostgreSQL: admin_shutdown, crash_shutdown, cannot_connect_now.
  '57P01',
  '57P02',
  '57P03',
]);

/** SQLSTATE class 08: connection exception. */
const CONNECTION_EXCEPTION_SQLSTATE = /^08[0-9A-Z]{3}$/;

const SOCKET_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
]);
const SOCKET_MESSAGE = /\b(?:ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|ENOTFOUND)\b/i;
// Drizzle's serialized error includes both markers. "Failed query" alone can
// come from search/HTTP clients; a port number alone is not database evidence.
const DRIZZLE_MESSAGE = /\bfailed query:[\s\S]*\nparams:/i;

function configuredEndpoint(): URL | undefined {
  try {
    const url = new URL(getDatabaseUrl());
    return url.protocol === 'postgres:' || url.protocol === 'postgresql:' ? url : undefined;
  } catch {
    return undefined;
  }
}

function normalizeHost(host: string): string {
  const unwrapped = host.toLowerCase().replace(/^\[|\]$/g, '');
  // Compare IPv4 endpoints and their IPv4-mapped IPv6 socket peers equally.
  if (isIP(unwrapped) === 4) return new URL(`postgresql://[::ffff:${unwrapped}]`).hostname;
  // URL uses a canonical IPv6 spelling, including IPv4-mapped addresses.
  if (isIP(unwrapped) !== 6) return unwrapped;
  try {
    return new URL(`postgresql://[${unwrapped}]`).hostname;
  } catch {
    // Scoped IPv6 addresses are valid socket addresses but not URL hosts.
    return unwrapped;
  }
}

function matchesDatabaseEndpoint(message: string, endpoint: URL | undefined): boolean {
  // Executors may receive a bare daemon error without DB configuration. A
  // well-known port alone cannot distinguish PostgreSQL from another service;
  // those callers still need driver/query evidence rather than a port fallback.
  if (!endpoint) return false;
  // Do not infer a database connection from an HTTP URL, even on the DB host.
  const socketMessage = message.replace(/https?:\/\/[^\s]+/gi, '');
  const host = normalizeHost(endpoint.hostname);
  const port = endpoint.port || '5432';
  // Strip serialization wrappers, but preserve address brackets and internal
  // colons. Split off the last :port: Node emits IPv6 peers without brackets.
  const tokens = socketMessage
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.replace(/^peer=/, ''))
    .map((token) => token.replace(/^[<[('"{`]+|[>\].,;!?)'"}`:]+$/g, ''));
  if (
    tokens.some((token) => {
      const separator = token.lastIndexOf(':');
      if (separator < 0 || token.slice(separator + 1) !== port) return false;
      const peerHost = normalizeHost(token.slice(0, separator));
      return peerHost === host;
    })
  )
    return true;
  // There is no trusted DNS-address cache here. An arbitrary numeric peer on
  // the same port is not evidence for a configured DNS endpoint. Driver/query
  // context still identifies DB failures reported with a resolved address.
  // Node DNS failures have no port. Require the DNS operation and exact host.
  return (
    /\bgetaddrinfo\s+(?:EAI_AGAIN|ENOTFOUND)\s+/i.test(socketMessage) &&
    tokens.some(
      (token, index) => /^(?:EAI_AGAIN|ENOTFOUND)$/i.test(token) && tokens[index + 1] === host
    )
  );
}

const TRANSIENT_CONNECTION_MESSAGE =
  /\b(?:CONNECTION_CLOSED|CONNECTION_ENDED|CONNECTION_DESTROYED|CONNECT_TIMEOUT)\b|connection terminated|terminating connection due to administrator command|server closed the connection unexpectedly/i;

function asRecord(value: unknown): ErrorRecord | undefined {
  return typeof value === 'object' && value !== null ? (value as ErrorRecord) : undefined;
}

function isTransientCode(code: unknown): boolean {
  return (
    typeof code === 'string' &&
    (TRANSIENT_CONNECTION_CODES.has(code) || CONNECTION_EXCEPTION_SQLSTATE.test(code))
  );
}

/**
 * True when `error` (or anything in its bounded `cause` chain) is a dropped or
 * refused database connection rather than a query, constraint, or permission
 * failure.
 */
export function isTransientDbConnectionError(error: unknown): boolean {
  const endpoint = configuredEndpoint();
  if (typeof error === 'string')
    return (
      TRANSIENT_CONNECTION_MESSAGE.test(error) ||
      ((DRIZZLE_MESSAGE.test(error) || matchesDatabaseEndpoint(error, endpoint)) &&
        SOCKET_MESSAGE.test(error))
    );
  let databaseContext = false;
  let socketFailure = false;
  const seen = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < 8; depth++) {
    const record = asRecord(current);
    if (!record || seen.has(record)) break;
    seen.add(record);
    databaseContext ||=
      record.name === 'RepositoryError' ||
      record.name === 'PostgresError' ||
      // Drizzle uses params; raw postgres.js (including transaction begin)
      // attaches query and parameters without a Drizzle wrapper.
      (typeof record.query === 'string' &&
        (Array.isArray(record.params) || Array.isArray(record.parameters))) ||
      (typeof record.message === 'string' &&
        (DRIZZLE_MESSAGE.test(record.message) ||
          matchesDatabaseEndpoint(record.message, endpoint)));
    socketFailure ||=
      SOCKET_CODES.has(String(record.code ?? record.errno)) ||
      (typeof record.message === 'string' && SOCKET_MESSAGE.test(record.message));
    if (isTransientCode(record.code) || isTransientCode(record.errno)) return true;
    if (typeof record.message === 'string' && TRANSIENT_CONNECTION_MESSAGE.test(record.message)) {
      return true;
    }
    current = record.cause ?? record.originalError;
  }
  return databaseContext && socketFailure;
}

export interface TransientDbRetryOptions {
  /** Total attempts including the first. Defaults to 4. */
  attempts?: number;
  /** First backoff delay; doubles per retry. Defaults to 250ms. */
  baseDelayMs?: number;
  /** Upper bound for one backoff delay. Defaults to 4000ms. */
  maxDelayMs?: number;
  /**
   * Extra veto for a transient error, e.g. once a side effect that must not
   * repeat has happened. Return false to rethrow at once.
   */
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  /** Called before each backoff. `attempt` is the attempt that just failed. */
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
  /** Test seam. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Run `operation`, repeating it with exponential backoff while it fails with a
 * transient database connection error. Any other error, or the last transient
 * one, is rethrown unchanged.
 *
 * Only wrap operations that are safe to repeat: reads, idempotent writes, or a
 * whole unit of work that rolled back with the dead connection.
 */
export async function retryOnTransientDbError<T>(
  operation: (attempt: number) => Promise<T>,
  options: TransientDbRetryOptions = {}
): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? 4);
  const baseDelayMs = options.baseDelayMs ?? 250;
  const maxDelayMs = options.maxDelayMs ?? 4000;
  const sleep = options.sleep ?? defaultSleep;
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation(attempt);
    } catch (error) {
      if (
        attempt >= attempts ||
        !isTransientDbConnectionError(error) ||
        options.shouldRetry?.(error, attempt) === false
      ) {
        throw error;
      }
      const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      options.onRetry?.(error, attempt, delayMs);
      await sleep(delayMs);
    }
  }
}
