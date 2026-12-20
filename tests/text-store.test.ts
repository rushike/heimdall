import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { HeimdallDB } from '../src/db/sqlite.js';
import type { TrackedEvent } from '../src/parsers/types.js';
import { isZstdAvailable } from '../src/storage/codec.js';

function makeEvent(overrides: Partial<TrackedEvent>): TrackedEvent {
  return {
    id: overrides.id ?? 'req-1',
    timestamp: overrides.timestamp ?? Date.now(),
    routing_mode: 'mitm',
    client_hint: 'antigravity',
    provider: 'gemini',
    host: 'daily-cloudcode-pa.googleapis.com',
    path: '/v1internal:streamGenerateContent?alt=sse',
    method: 'POST',
    model: 'gemini-2.5-pro',
    stream: true,
    conv_id: null,
    conv_tag: null,
    prompt_text: 'hello',
    first_prompt_text: 'hello',
    first_prompt_hash: 'abc123',
    is_compacted: false,
    status_code: 200,
    latency_ms: 100,
    ttft_ms: 20,
    input_tokens: 10,
    output_tokens: 5,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    total_tokens: 15,
    context_messages_count: 2,
    context_chars: 30,
    tools_count: 0,
    max_tokens: 1024,
    temperature: null,
    request_bytes: 100,
    response_bytes: 50,
    stop_reason: 'STOP',
    error_message: null,
    metadata_json: null,
    ...overrides,
  };
}

describe('TextStore & HeimdallDB raw req/res chunked storage', () => {
  const tempDirs: string[] = [];

  function makeTmpDbPath(): { dir: string; dbPath: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ti-store-test-'));
    tempDirs.push(dir);
    return { dir, dbPath: path.join(dir, 'proxy.db') };
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates shared request messages across turns and leaves legacy context columns NULL', () => {
    const { dbPath } = makeTmpDbPath();
    const db = new HeimdallDB(dbPath);
    const sharedSys = { role: 'system', content: 'Shared system instruction. '.repeat(200) };
    const req1 = JSON.stringify({
      model: 'gpt-4o',
      messages: [sharedSys, { role: 'user', content: 'Question one' }],
    });
    const req2 = JSON.stringify({
      model: 'gpt-4o',
      messages: [
        sharedSys,
        { role: 'user', content: 'Question one' },
        { role: 'assistant', content: 'Answer one' },
        { role: 'user', content: 'Question two' },
      ],
    });

    db.insertEvent(
      makeEvent({ id: 't1', timestamp: 1000, provider: 'openai', prompt_text: 'Question one', first_prompt_text: 'Question one' }),
      { requestBody: req1, responseBody: '{"ok":1}' },
    );
    db.insertEvent(
      makeEvent({ id: 't2', timestamp: 2000, provider: 'openai', prompt_text: 'Question two', first_prompt_text: 'Question one' }),
      { requestBody: req2, responseBody: '{"ok":2}' },
    );

    const rawCheck = new Database(dbPath, { readonly: true });
    const row = rawCheck
      .prepare('SELECT context_text, context_refs, prompt_text, first_prompt_text FROM requests WHERE id = ?')
      .get('t2') as Record<string, unknown>;
    const payloadCount = (rawCheck.prepare('SELECT COUNT(*) AS c FROM payloads').get() as { c: number }).c;
    rawCheck.close();
    expect(row.context_text).toBeNull();
    expect(row.context_refs).toBeNull();
    expect(row.prompt_text).toBeNull();
    expect(row.first_prompt_text).toBeNull();
    expect(payloadCount).toBe(0);

    const t2 = db.getRequestById('t2');
    expect(t2?.request_body).toBe(req2);
    expect(t2?.response_body).toBe('{"ok":2}');
    expect(t2?.prompt_text).toBe('Question two');
    expect(t2?.first_prompt_text).toBe('Question one');

    const stats = db.getStorageStats();
    expect(stats.total_chunks).toBeLessThan(stats.total_refs);
    expect(stats.legacy_inline_rows).toBe(0);

    db.close();
  });

  it('packs loose chunks into framed .pack files and searches request & response chunks', () => {
    const { dir, dbPath } = makeTmpDbPath();
    const codec = isZstdAvailable() ? 'zstd' : 'deflate';
    const db = new HeimdallDB(dbPath, false, { codec });

    const reqs: string[] = [];
    const ress: string[] = [];
    for (let i = 0; i < 6; i++) {
      const req = JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: `Entry ${i} ` + `req-${i}-`.repeat(600) }],
      });
      const res = `data: {"text":"ResponseToken_${i} ` + `res-${i}-`.repeat(500) + '"}\n\n';
      reqs.push(req);
      ress.push(res);
      db.insertEvent(
        makeEvent({
          id: `p-${i}`,
          timestamp: 1000 + i,
          provider: 'openai',
          prompt_text: `prompt ${i}`,
          first_prompt_text: 'shared first',
        }),
        { requestBody: req, responseBody: res },
      );
    }

    const packRes = db.packLooseChunks({ minAgeHours: 0, frameTargetBytes: 16 * 1024 });
    expect(packRes.pack_id).not.toBeNull();
    expect(packRes.frames_written).toBeGreaterThan(1);
    expect(fs.existsSync(path.join(dir, 'packs', `${packRes.pack_id}.pack`))).toBe(true);

    for (let i = 0; i < 6; i++) {
      const r = db.getRequestById(`p-${i}`);
      expect(r?.request_body).toBe(reqs[i]);
      expect(r?.response_body).toBe(ress[i]);
    }

    const reqHits = db.searchText('Entry 4 req-4-');
    expect(reqHits).toHaveLength(1);
    expect(reqHits[0].request_id).toBe('p-4');
    expect(reqHits[0].fields).toContain('request');

    const resHits = db.searchText('ResponseToken_3');
    expect(resHits).toHaveLength(1);
    expect(resHits[0].request_id).toBe('p-3');
    expect(resHits[0].fields).toContain('response');

    db.close();
  });

  it('prunes old request/response refs and garbage-collects orphaned loose chunks', () => {
    const { dbPath } = makeTmpDbPath();
    const db = new HeimdallDB(dbPath);
    db.insertEvent(
      makeEvent({ id: 'old-1', timestamp: 1000, provider: 'openai' }),
      { requestBody: '{"messages":[{"role":"user","content":"old"}]}', responseBody: '{"ok":true}' },
    );

    const gc = db.gcChunks({ pruneOlderThanDays: 1 });
    expect(gc.pruned_requests).toBe(1);
    expect(gc.deleted_loose_chunks).toBeGreaterThan(0);
    expect(db.getRequestById('old-1')?.request_body).toBeNull();

    db.close();
  });
});
