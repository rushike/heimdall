import BetterSqlite3 from 'better-sqlite3';

export interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteDatabase {
  readonly driver: 'better-sqlite3';
  exec(sql: string): void;
  pragma(statement: string): unknown;
  prepare(sql: string): SqliteStatement;
  transaction<T extends (...args: never[]) => unknown>(fn: T): T;
  close(): void;
}

export interface OpenSqliteOptions {
  readonly?: boolean;
}

/**
 * Opens a SQLite database using `better-sqlite3` (v13+, Node >= 22).
 */
export function openSqliteDatabase(
  filePath: string,
  options: OpenSqliteOptions = {},
): SqliteDatabase {
  const readonlyMode = Boolean(options.readonly);
  const db = new BetterSqlite3(filePath, readonlyMode ? { readonly: true } : undefined);
  return {
    driver: 'better-sqlite3',
    exec: (sql: string) => {
      db.exec(sql);
    },
    pragma: (statement: string) => db.pragma(statement),
    prepare: (sql: string) => db.prepare(sql),
    transaction: <T extends (...args: never[]) => unknown>(fn: T): T =>
      db.transaction(fn) as unknown as T,
    close: () => {
      db.close();
    },
  };
}
