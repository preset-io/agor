/**
 * SQLite busy_timeout must hold on every libsql connection, not only the first.
 *
 * libsql hands its connection to `transaction()` and serves other queries from
 * another connection (0.17 opened a fresh one; 0.18 draws from a pool). A
 * `PRAGMA busy_timeout` issued once through `client.execute` only configures
 * the connection it ran on, so other processes' locks (CLI, executor, a second
 * daemon) would fail with SQLITE_BUSY immediately on the other connections.
 * The client's `timeout` option applies the timeout to every connection.
 *
 * This exercises the libsql client directly, the layer whose connection
 * handling is under test, rather than a Drizzle transaction.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client, Transaction } from '@libsql/client';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabaseAsync } from './client';

const pragma = async (target: Client | Transaction, name: string): Promise<number> => {
  const result = await target.execute(`PRAGMA ${name}`);
  return Number(Object.values(result.rows[0] ?? {})[0]);
};

describe('SQLite busy_timeout across libsql connections', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('applies the 5s busy timeout to a connection other than the setup one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agor-busy-timeout-'));
    dirs.push(dir);
    const db = await createDatabaseAsync({
      dialect: 'sqlite',
      url: `file:${join(dir, 'agor.db')}`,
    });
    const client = (db as unknown as { $client: Client }).$client;
    try {
      expect(await pragma(client, 'busy_timeout')).toBe(5000);

      // The open transaction holds the setup connection, so this client query
      // is served by a different connection.
      const tx = await client.transaction('read');
      try {
        expect(await pragma(tx, 'busy_timeout')).toBe(5000);
        expect(await pragma(client, 'busy_timeout')).toBe(5000);
        expect(await pragma(client, 'foreign_keys')).toBe(1);
      } finally {
        await tx.rollback();
      }
    } finally {
      client.close();
    }
  });
});
