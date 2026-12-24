import { createRequire } from 'node:module';

export interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteDatabase {
  readonly driver: 'better-sqlite3' | 'node:sqlite';
  exec(sql: string): void;
  pragma(statement: string): unknown;
  prepare(sql: string): SqliteStatement;
  transaction<T extends (...args: never[]) => unknown>(fn: T): T;
  close(): void;
}

export interface OpenSqliteOptions {
  readonly?: boolean;
  /** Force a specific driver (primarily for testing). */
  forceDriver?: 'better-sqlite3' | 'node:sqlite';
}

const require = createRequire(import.meta.url);

function getNodeMajorVersion(): number {
  const major = Number(process.versions.node.split('.')[0]);
  return Number.isFinite(major) ? major : 0;
}

function normalizeNodeSqliteParam(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

function wrapBetterSqlite3(filePath: string, readonlyMode: boolean): SqliteDatabase {
  const BetterSqlite3 = require('better-sqlite3') as new (
    path: string,
    opts?: { readonly?: boolean },
  ) => {
    exec(sql: string): unknown;
    pragma(statement: string): unknown;
    prepare(sql: string): SqliteStatement;
    transaction<T extends (...args: never[]) => unknown>(fn: T): T;
    close(): void;
  };

  const db = new BetterSqlite3(filePath, readonlyMode ? { readonly: true } : undefined);
  return {
    driver: 'better-sqlite3',
    exec: (sql: string) => {
      db.exec(sql);
    },
    pragma: (statement: string) => db.pragma(statement),
    prepare: (sql: string) => db.prepare(sql),
    transaction: <T extends (...args: never[]) => unknown>(fn: T): T => db.transaction(fn),
    close: () => {
      db.close();
    },
  };
}

function wrapNodeSqlite(filePath: string, readonlyMode: boolean): SqliteDatabase {
  const sqlite = require('node:sqlite') as {
    DatabaseSync: new (
      path: string,
      opts?: { readOnly?: boolean },
    ) => {
      exec(sql: string): void;
      prepare(sql: string): {
        run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
        get(...params: unknown[]): unknown;
        all(...params: unknown[]): unknown[];
      };
      close(): void;
    };
  };

  const db = new sqlite.DatabaseSync(filePath, readonlyMode ? { readOnly: true } : {});
  let txDepth = 0;

  return {
    driver: 'node:sqlite',
    exec: (sql: string) => {
      db.exec(sql);
    },
    pragma: (statement: string) => {
      const trimmed = statement.trim();
      if (trimmed.includes('=')) {
        db.exec(`PRAGMA ${trimmed}`);
        return undefined;
      }
      return db.prepare(`PRAGMA ${trimmed}`).all();
    },
    prepare: (sql: string): SqliteStatement => {
      const stmt = db.prepare(sql);
      return {
        run: (...params: unknown[]) => stmt.run(...params.map(normalizeNodeSqliteParam)),
        get: (...params: unknown[]) => stmt.get(...params.map(normalizeNodeSqliteParam)),
        all: (...params: unknown[]) => stmt.all(...params.map(normalizeNodeSqliteParam)),
      };
    },
    transaction: <T extends (...args: never[]) => unknown>(fn: T): T => {
      return ((...args: Parameters<T>) => {
        const isRoot = txDepth === 0;
        const savepoint = `sp_${txDepth}`;
        db.exec(isRoot ? 'BEGIN' : `SAVEPOINT ${savepoint}`);
        txDepth += 1;
        try {
          const result = fn(...(args as never[]));
          txDepth -= 1;
          db.exec(isRoot ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`);
          return result;
        } catch (err) {
          txDepth -= 1;
          try {
            db.exec(isRoot ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${savepoint}`);
            if (!isRoot) db.exec(`RELEASE SAVEPOINT ${savepoint}`);
          } catch {
            // Preserve original error
          }
          throw err;
        }
      }) as T;
    },
    close: () => {
      db.close();
    },
  };
}

/**
 * Opens a SQLite database using:
 * - Node <= 22: `better-sqlite3` when installed, falling back to built-in `node:sqlite`.
 * - Node >= 23: built-in `node:sqlite` (`DatabaseSync`) directly (zero native deps).
 */
export function openSqliteDatabase(
  filePath: string,
  options: OpenSqliteOptions = {},
): SqliteDatabase {
  const readonlyMode = Boolean(options.readonly);

  if (options.forceDriver === 'node:sqlite') {
    return wrapNodeSqlite(filePath, readonlyMode);
  }
  if (options.forceDriver === 'better-sqlite3') {
    return wrapBetterSqlite3(filePath, readonlyMode);
  }

  const major = getNodeMajorVersion();
  if (major <= 22) {
    try {
      return wrapBetterSqlite3(filePath, readonlyMode);
    } catch {
      return wrapNodeSqlite(filePath, readonlyMode);
    }
  }

  return wrapNodeSqlite(filePath, readonlyMode);
}
