import { describe, expect, it } from 'vitest';
import { openSqliteDatabase } from '../src/db/driver.js';
import { HeimdallDB } from '../src/db/sqlite.js';

describe('SQLite driver adapter (better-sqlite3)', () => {
  it('supports exec, pragma, prepare, and nested transactions', () => {
    const db = openSqliteDatabase(':memory:');
    try {
      expect(db.driver).toBe('better-sqlite3');
      db.pragma('foreign_keys = ON');
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, flag INTEGER, note TEXT)');

      const insert = db.prepare('INSERT INTO items (name, flag, note) VALUES (?, ?, ?)');
      const tx = db.transaction(() => {
        insert.run('first', 1, null);
        const inner = db.transaction(() => {
          insert.run('second', 0, 'ok');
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

  it('persists HeimdallDB.insertEvent cleanly', () => {
    const db = new HeimdallDB(':memory:');
    try {
      db.insertEvent(
        {
          id: '01950000-0000-7000-8000-000000000001',
          timestamp: Date.now(),
          routing_mode: 'mitm',
          client_hint: 'test-client',
          provider: 'openai',
          host: 'api.openai.com',
          path: '/v1/chat/completions',
          method: 'POST',
          model: 'gpt-4o',
          stream: false,
          conv_id: null,
          conv_tag: null,
          prompt_text: 'hello world',
          first_prompt_text: 'hello world',
          first_prompt_hash: 'abc123',
          is_compacted: false,
          status_code: 200,
          latency_ms: 120,
          ttft_ms: null,
          input_tokens: 10,
          output_tokens: 5,
          cache_read_tokens: null,
          cache_write_tokens: null,
          reasoning_tokens: null,
          total_tokens: 15,
          context_messages_count: 1,
          context_chars: 11,
          tools_count: 0,
          max_tokens: null,
          temperature: null,
          request_bytes: 100,
          response_bytes: 50,
          stop_reason: 'stop',
          error_message: null,
          metadata_json: null,
        },
        {
          requestBody: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hello world' }] }),
          responseBody: JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hi' } }] }),
        },
      );

      const recent = db.getRecentRequests({ limit: 10 });
      expect(recent).toHaveLength(1);
      expect(recent[0].id).toBe('01950000-0000-7000-8000-000000000001');
      expect(recent[0].total_tokens).toBe(15);
    } finally {
      db.close();
    }
  });
});
