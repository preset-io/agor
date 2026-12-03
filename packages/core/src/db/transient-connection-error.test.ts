import { describe, expect, it, vi } from 'vitest';
import {
  isTransientDbConnectionError,
  retryOnTransientDbError,
} from './transient-connection-error';

/** The shape postgres.js throws when a write hits a socket the server closed. */
const connectionClosed = () =>
  Object.assign(new Error('write CONNECTION_CLOSED db.example.invalid:5432'), {
    code: 'CONNECTION_CLOSED',
  });

describe('transient database connection errors', () => {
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
