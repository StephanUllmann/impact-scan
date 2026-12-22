import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

/**
 * Lightweight D1Database adapter backed by Node 26's built-in `node:sqlite`
 * for fast, deterministic integration testing of SQL migrations, seeds, and Hono routes.
 */
export function createTestD1(sqlFiles: string[] = []): D1Database {
  const sqlite = new DatabaseSync(':memory:');

  for (const filePath of sqlFiles) {
    const sql = readFileSync(filePath, 'utf8');
    sqlite.exec(sql);
  }

  function makePrepared(query: string, boundValues: unknown[] = []): D1PreparedStatement {
    const stmtObj = {
      bind(...values: unknown[]) {
        return makePrepared(query, values);
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        const prepared = sqlite.prepare(query);
        const row = prepared.get(...(boundValues as never[])) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        if (colName) return (row[colName] as T) ?? null;
        return row as T;
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        return stmtObj.execute<T>();
      },
      // Synchronous, so a batch never interleaves with another request on this connection.
      execute<T = Record<string, unknown>>(): D1Result<T> {
        if (sqlite.prepare(query).columns().length === 0) return stmtObj.write<T>();
        const prepared = sqlite.prepare(query);
        const rows = prepared.all(...(boundValues as never[])) as T[];
        return {
          results: rows,
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: rows.length,
            rows_written: 0,
            last_row_id: 0,
            changed_db: false,
            changes: 0,
          },
        };
      },
      async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        return stmtObj.execute<T>();
      },
      write<T = Record<string, unknown>>(): D1Result<T> {
        const prepared = sqlite.prepare(query);
        const info = prepared.run(...(boundValues as never[]));
        return {
          results: [] as T[],
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: 0,
            rows_written: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
            changed_db: Number(info.changes ?? 0) > 0,
            changes: Number(info.changes ?? 0),
          },
        };
      },
      async raw<T = unknown[]>(): Promise<T[]> {
        const prepared = sqlite.prepare(query);
        const rows = prepared.all(...(boundValues as never[])) as Record<string, unknown>[];
        return rows.map((r) => Object.values(r)) as T[];
      },
    };
    return stmtObj as unknown as D1PreparedStatement;
  }

  const d1 = {
    prepare(query: string) {
      return makePrepared(query);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      sqlite.exec('BEGIN');
      try {
        const results: D1Result<T>[] = [];
        for (const s of statements) {
          results.push((s as unknown as { execute<R>(): D1Result<R> }).execute<T>());
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(query: string): Promise<D1ExecResult> {
      sqlite.exec(query);
      return { count: 1, duration: 0 };
    },
    async dump(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    },
    withSession() {
      return d1 as unknown as D1DatabaseSession;
    },
  };

  return d1 as unknown as D1Database;
}
