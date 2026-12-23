import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  isTransientDbConnectionError,
  retryOnTransientDbError,
  TRANSIENT_DB_CONNECTION_ERROR_REASON,
} from './transient-connection-error';

/** The shape postgres.js throws when a write hits a socket the server closed. */
const connectionClosed = () =>
  Object.assign(new Error('write CONNECTION_CLOSED db.example.invalid:5432'), {
    code: 'CONNECTION_CLOSED',
  });

describe('transient database connection errors', () => {
  it.each(['ECONNRESET', 'EPIPE'])(
    'recognizes the daemon retry verdict after %s is serialized',
    (code) => {
      const relayed = JSON.parse(
        JSON.stringify({
          name: 'Unavailable',
          code: 503,
          className: 'unavailable',
          data: { reason: TRANSIENT_DB_CONNECTION_ERROR_REASON },
        })
      );
      expect(isTransientDbConnectionError(relayed)).toBe(true);
      expect(isTransientDbConnectionError({ ...relayed, code: 403 })).toBe(false);
      expect(
        isTransientDbConnectionError({ ...relayed, data: { reason: 'provider_unavailable' } })
      ).toBe(false);
      expect(isTransientDbConnectionError({ query: 'select 1', params: [], cause: { code } })).toBe(
        false
      );
    }
  );

  it('classifies dropped connections, including wrapped and relayed ones', () => {
    expect(isTransientDbConnectionError(connectionClosed())).toBe(true);
    expect(
      isTransientDbConnectionError(new Error('update failed', { cause: connectionClosed() }))
    ).toBe(true);
    expect(isTransientDbConnectionError('write CONNECTION_CLOSED db.example.invalid:5432')).toBe(
      true
    );
    expect(isTransientDbConnectionError(Object.assign(new Error('x'), { code: '08006' }))).toBe(
      true
    );
    expect(isTransientDbConnectionError(Object.assign(new Error('dup'), { code: '23505' }))).toBe(
      false
    );
    expect(isTransientDbConnectionError(new Error('Missing required environment variables'))).toBe(
      false
    );
  });

  it('classifies an actual DrizzleQueryError by its cause, not query parameters', () => {
    expect(
      isTransientDbConnectionError(
        new DrizzleQueryError(
          'select 1',
          [],
          Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })
        )
      )
    ).toBe(true);
    expect(
      isTransientDbConnectionError(
        new DrizzleQueryError('update tasks set data = ?', ['prompt'], connectionClosed())
      )
    ).toBe(true);
    expect(
      isTransientDbConnectionError(
        new DrizzleQueryError(
          'insert into tasks values (?)',
          ['EPIPE ECONNRESET CONNECTION_CLOSED'],
          Object.assign(new Error('constraint'), { code: '23505' })
        )
      )
    ).toBe(false);
  });

  it('does not classify SQL params or non-database socket errors as a database outage', () => {
    for (const error of [
      new Error(
        'Failed query: insert into prompts values (?) params: EPIPE ECONNRESET CONNECTION_CLOSED',
        {
          cause: Object.assign(new Error('constraint'), { code: '23505' }),
        }
      ),
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }),
      new Error('download EPIPE'),
    ])
      expect(isTransientDbConnectionError(error)).toBe(false);
  });

  it('repeats only transient failures, a bounded number of times', async () => {
    const sleep = vi.fn(async () => undefined);
    const flaky = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(connectionClosed())
      .mockResolvedValueOnce('ok');
    await expect(retryOnTransientDbError(flaky, { sleep })).resolves.toBe('ok');
    expect(flaky).toHaveBeenCalledTimes(2);

    const down = vi.fn(async () => {
      throw connectionClosed();
    });
    await expect(retryOnTransientDbError(down, { sleep })).rejects.toThrow(/CONNECTION_CLOSED/);
    expect(down).toHaveBeenCalledTimes(4);

    const broken = vi.fn(async () => {
      throw new Error('constraint');
    });
    await expect(retryOnTransientDbError(broken, { sleep })).rejects.toThrow('constraint');
    expect(broken).toHaveBeenCalledTimes(1);
  });
});
