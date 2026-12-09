/**
 * SQLite busy_timeout must hold on every libsql connection, not only the first.
 *
 * libsql hands its connection to `transaction()` and serves later queries from
 * another connection (0.17 opened a fresh one; 0.18 draws from a pool). A
 * `PRAGMA busy_timeout` issued once through `client.execute` only configures
 * the connection it ran on, so after the first transaction other processes'
 * locks (CLI, executor, a second daemon) fail with SQLITE_BUSY immediately.
 * The client's `timeout` option applies the timeout to every connection.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabaseAsync } from './client';

type SQLiteDb = {
  all<T>(query: ReturnType<typeof sql>): Promise<T[]>;
  transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T>;
  $client: { close(): void };
};

const pragma = async (db: SQLiteDb, name: string): Promise<number> => {
  const rows = await db.all<Record<string, number>>(sql.raw(`PRAGMA ${name}`));
  return Number(Object.values(rows[0] ?? {})[0]);
};

describe('SQLite busy_timeout across libsql connections', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the 5s busy timeout and foreign keys after a transaction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agor-busy-timeout-'));
    dirs.push(dir);
    const db = (await createDatabaseAsync({
      dialect: 'sqlite',
      url: `file:${join(dir, 'agor.db')}`,
    })) as unknown as SQLiteDb;
    try {
      expect(await pragma(db, 'busy_timeout')).toBe(5000);

      // While a transaction holds the setup connection, a query on the client
      // must be served by a different connection.
      const outside = await db.transaction(async () => ({
        busyTimeout: await pragma(db, 'busy_timeout'),
        foreignKeys: await pragma(db, 'foreign_keys'),
      }));

      expect(outside).toEqual({ busyTimeout: 5000, foreignKeys: 1 });
      expect(await pragma(db, 'busy_timeout')).toBe(5000);
    } finally {
      db.$client.close();
    }
  });
});
