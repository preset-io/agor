import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isTransientDbConnectionError,
  retryOnTransientDbError,
} from './transient-connection-error';

/** The shape postgres.js throws when a write hits a socket the server closed. */
function connectionClosed(): Error {
  return Object.assign(new Error('write CONNECTION_CLOSED db.example.invalid:5432'), {
    code: 'CONNECTION_CLOSED',
    errno: 'CONNECTION_CLOSED',
  });
}

describe('isTransientDbConnectionError', () => {
  beforeEach(() => vi.stubEnv('DATABASE_URL', 'postgresql://10.0.0.5:5432/agor'));
  afterEach(() => vi.unstubAllEnvs());
  it.each([
    ['postgres.js CONNECTION_CLOSED', connectionClosed()],
    ['postgres.js CONNECTION_ENDED', Object.assign(new Error('x'), { code: 'CONNECTION_ENDED' })],
    [
      'database socket reset',
      Object.assign(
        new Error('database query failed', {
          cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
        }),
        { query: 'select 1', params: [] }
      ),
    ],
    [
      'ETIMEDOUT',
      Object.assign(new Error('connect ETIMEDOUT 10.0.0.5:5432'), { code: 'ETIMEDOUT' }),
    ],
    [
      'EAI_AGAIN',
      Object.assign(new Error('connect EAI_AGAIN 10.0.0.5:5432'), { code: 'EAI_AGAIN' }),
    ],
    [
      'proxy refused socket',
      new Error('connect ECONNREFUSED 10.0.0.5:6432'),
      'postgresql://10.0.0.5:6432/agor',
    ],
    [
      'stored proxy socket error',
      'connect ECONNREFUSED 10.0.0.6:6432',
      'postgresql://10.0.0.6:6432/agor',
    ],
    [
      'wrapped proxy timeout',
      new Error('launch failed', {
        cause: Object.assign(new Error('connect ETIMEDOUT [::1]:6432'), { code: 'ETIMEDOUT' }),
      }),
      'postgresql://[::1]:6432/agor',
    ],
    ['proxy broken pipe', 'write EPIPE [::1]:6432', 'postgresql://[::1]:6432/agor'],
    ['admin shutdown SQLSTATE', Object.assign(new Error('terminating'), { code: '57P01' })],
    ['connection exception class 08', Object.assign(new Error('x'), { code: '08006' })],
    [
      'repository wrapper with the driver error as cause',
      new Error('Failed to update task: boom', { cause: connectionClosed() }),
    ],
    [
      'message only, as relayed across Feathers or stored on a Task',
      new Error('write CONNECTION_CLOSED agor-db.example.invalid:5432'),
    ],
    ['stored Task.error_message string', 'write CONNECTION_CLOSED agor-db.example.invalid:5432'],
    ['pg pool termination message', new Error('Connection terminated unexpectedly')],
  ])('classifies %s as transient', (_label, error, databaseUrl?: string) => {
    if (databaseUrl) vi.stubEnv('DATABASE_URL', databaseUrl);
    expect(isTransientDbConnectionError(error)).toBe(true);
  });

  it.each([
    [
      'non-DB fetch refused',
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:443'), {
          code: 'ECONNREFUSED',
        }),
      }),
    ],
    [
      'unattributed socket reset',
      Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
    ],
    ['stored non-DB socket error', 'fetch failed: ECONNREFUSED'],
    [
      'vault database credential fetch',
      new Error('vault database credential fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:443'), {
          code: 'ECONNREFUSED',
        }),
      }),
    ],
    ['database backup HTTP timeout', 'database backup upload failed: ETIMEDOUT 10.0.0.5:443'],
    [
      'database secret DNS lookup',
      Object.assign(new Error('database secret lookup: EAI_AGAIN vault.internal'), {
        code: 'EAI_AGAIN',
      }),
    ],
    [
      'database query tool credential lookup',
      'database query tool credential fetch: ETIMEDOUT vault.internal:443',
    ],
    ['unique violation', Object.assign(new Error('duplicate key'), { code: '23505' })],
    ['permission error', new Error('Authorization to launch this task is unavailable')],
    ['missing env vars', new Error('Missing required environment variables: FOO')],
    ['nullish', undefined],
    ['unrelated string', 'Claude access token expired'],
  ])('does not classify %s as transient', (_label, error) => {
    expect(isTransientDbConnectionError(error)).toBe(false);
  });

  const dbCases = [
    ['DNS EAI_AGAIN', new Error('getaddrinfo EAI_AGAIN postgres')],
    [
      'DNS ENOTFOUND',
      Object.assign(new Error('getaddrinfo ENOTFOUND postgres'), {
        code: 'ENOTFOUND',
        hostname: 'postgres',
        syscall: 'getaddrinfo',
      }),
    ],
    ['DNS stored ENOTFOUND', 'getaddrinfo ENOTFOUND postgres'],
    ['prefixed query Error', 'Error: Failed query: select 1\nparams: \ncause: read ECONNRESET'],
    [
      'prefixed query task',
      'Task launch failed: Failed query: select 1\nparams: \ncause: connect ETIMEDOUT',
    ],
    [
      'prefixed query nested',
      'RepositoryError: Error: Failed query: select 1\nparams: \ncause: write EPIPE',
    ],
  ] as const;
  it.each(dbCases)('retries DB %s', (_label, error) => {
    vi.stubEnv('DATABASE_URL', 'postgresql://postgres:5544/agor');
    expect(isTransientDbConnectionError(error)).toBe(true);
  });

  const nonDbCases = [
    ['HTTPS DB port', 'https://api.example.invalid:5432 ETIMEDOUT'],
    ['HTTP proxy port', new Error('request http://upload.example.invalid:6432 ECONNRESET')],
    ['HTTPS configured host', 'https://postgres:5432 ETIMEDOUT', 'postgresql://postgres:5432/agor'],
    ['non-DB failed query', 'failed query: search service ECONNRESET'],
    ['non-DB index query', 'Failed query: remote index ETIMEDOUT'],
    ['query without params', new Error('failed query: remote index EPIPE')],
    ['unconfigured DNS host', 'getaddrinfo EAI_AGAIN vault.internal'],
    ['DNS host suffix', 'getaddrinfo ENOTFOUND postgres.evil.invalid'],
    ['wrong socket port', 'connect ETIMEDOUT postgres:5432'],
    ['unconfigured DB port', 'connect ECONNREFUSED other.internal:5432'],
  ] as const;
  it.each(nonDbCases)('rejects non-DB %s', (_label, error, databaseUrl?: string) => {
    vi.stubEnv('DATABASE_URL', databaseUrl ?? 'postgresql://postgres:5544/agor');
    expect(isTransientDbConnectionError(error)).toBe(false);
  });

  it('stops on a cyclic cause chain', () => {
    const error = new Error('outer') as Error & { cause?: unknown };
    error.cause = error;
    expect(isTransientDbConnectionError(error)).toBe(false);
  });
});

describe('retryOnTransientDbError', () => {
  const sleep = vi.fn(async () => undefined);

  it('repeats an operation that lost its connection until it succeeds', async () => {
    sleep.mockClear();
    const operation = vi
      .fn<(attempt: number) => Promise<string>>()
      .mockRejectedValueOnce(connectionClosed())
      .mockRejectedValueOnce(connectionClosed())
      .mockResolvedValueOnce('ok');
    await expect(retryOnTransientDbError(operation, { sleep })).resolves.toBe('ok');
    expect(operation).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[250], [500]]);
  });

  it('rethrows a non-transient error at once', async () => {
    const failure = new Error('constraint');
    const operation = vi.fn(async () => {
      throw failure;
    });
    await expect(retryOnTransientDbError(operation, { sleep })).rejects.toBe(failure);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('gives up after the bounded number of attempts with the last error', async () => {
    const last = connectionClosed();
    const operation = vi
      .fn<() => Promise<never>>()
      .mockRejectedValueOnce(connectionClosed())
      .mockRejectedValueOnce(last);
    await expect(retryOnTransientDbError(operation, { attempts: 2, sleep })).rejects.toBe(last);
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it('honours a veto for a side effect that must not repeat', async () => {
    const operation = vi.fn(async () => {
      throw connectionClosed();
    });
    await expect(
      retryOnTransientDbError(operation, { sleep, shouldRetry: () => false })
    ).rejects.toThrow(/CONNECTION_CLOSED/);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('caps the backoff delay', async () => {
    const delays: number[] = [];
    const operation = vi.fn(async () => {
      throw connectionClosed();
    });
    await expect(
      retryOnTransientDbError(operation, {
        attempts: 5,
        baseDelayMs: 1000,
        maxDelayMs: 2500,
        sleep,
        onRetry: (_error, _attempt, delayMs) => delays.push(delayMs),
      })
    ).rejects.toThrow();
    expect(delays).toEqual([1000, 2000, 2500, 2500]);
  });
});
