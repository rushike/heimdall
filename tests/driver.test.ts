import { describe, expect, it } from 'vitest';
import { openSqliteDatabase } from '../src/db/driver.js';

describe('dual SQLite driver adapter', () => {
  it('supports exec, pragma, prepare, and nested transactions on built-in node:sqlite', () => {
    const db = openSqliteDatabase(':memory:', { forceDriver: 'node:sqlite' });
    try {
      expect(db.driver).toBe('node:sqlite');
      db.pragma('foreign_keys = ON');
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, flag INTEGER, note TEXT)');

      const insert = db.prepare('INSERT INTO items (name, flag, note) VALUES (?, ?, ?)');
      const tx = db.transaction(() => {
        insert.run('first', true, undefined);
        const inner = db.transaction(() => {
          insert.run('second', false, 'ok');
        });
        inner();
      });
      tx();

      const rows = db.prepare('SELECT id, name, flag, note FROM items ORDER BY id').all() as Array<{
        id: number;
        name: string;
        flag: number;
        note: string | null;
      }>;
      expect(rows).toEqual([
        { id: 1, name: 'first', flag: 1, note: null },
        { id: 2, name: 'second', flag: 0, note: 'ok' },
      ]);

      // Verify rollback on throw inside transaction
      const failingTx = db.transaction(() => {
        insert.run('rolled-back', 1, 'nope');
        throw new Error('boom');
      });
      expect(() => failingTx()).toThrow('boom');
      expect((db.prepare('SELECT COUNT(*) as c FROM items').get() as { c: number }).c).toBe(2);
    } finally {
      db.close();
    }
  });
});
