import { describe, expect, it } from 'vitest';
import { HeimdallDB } from '../src/db/sqlite.js';
import { isPrefix, linkConversations } from '../src/etl/link-convs.js';
import type { TrackedEvent } from '../src/parsers/types.js';
import { generateUuidV7 } from '../src/utils/uuidv7.js';

function makeEvent(overrides: Partial<TrackedEvent>): TrackedEvent {
  const ts = overrides.timestamp ?? 1_700_000_000_000;
  return {
    id: overrides.id ?? generateUuidV7(ts),
    timestamp: ts,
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
    first_prompt_hash: 'h1',
    is_compacted: false,
    status_code: 200,
    latency_ms: 100,
    ttft_ms: 20,
    input_tokens: 100,
    output_tokens: 20,
    cache_read_tokens: 50,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    total_tokens: 120,
    context_messages_count: 1,
    context_chars: 10,
    tools_count: 0,
    max_tokens: 1024,
    temperature: null,
    request_bytes: 100,
    response_bytes: 50,
    stop_reason: 'STOP',
    error_message: null,
    ...overrides,
  };
}

function makeGeminiReq(contents: Array<{ role: string; text: string }>, sys = 'system rules'): string {
  return JSON.stringify({
    model: 'gemini-2.5-pro',
    request: {
      systemInstruction: { parts: [{ text: sys }] },
      contents: contents.map((c) => ({ role: c.role, parts: [{ text: c.text }] })),
    },
  });
}

describe('linkConversations (request_refs trimmed prefix)', () => {
  it('generateUuidV7 produces time-ordered UUIDv7 strings', () => {
    const a = generateUuidV7(1_700_000_000_000);
    const b = generateUuidV7(1_700_000_000_010);
    expect(a[14]).toBe('7');
    expect(b[14]).toBe('7');
    expect(a < b).toBe(true);
  });

  it('isPrefix handles strict, equal, empty, and diverging arrays', () => {
    expect(isPrefix([1, 2], [1, 2, 3])).toBe(true);
    expect(isPrefix([1, 2], [1, 2])).toBe(true);
    expect(isPrefix([1, 2], [1, 3, 2])).toBe(false);
    expect(isPrefix([], [1, 2])).toBe(false);
    expect(isPrefix([1, 2, 3], [1, 2])).toBe(false);
  });

  it('links multi-turn conversations across cache misses, model switches, and interleaved side calls', () => {
    const db = new HeimdallDB(':memory:');
    try {
      const t0 = 1_700_000_000_000;
      const e1 = makeEvent({ id: generateUuidV7(t0 + 1000), timestamp: t0 + 1000, model: 'gemini-2.5-pro', cache_read_tokens: 0 });
      const side = makeEvent({ id: generateUuidV7(t0 + 2000), timestamp: t0 + 2000, model: 'gemini-2.5-flash', cache_read_tokens: 0 });
      const e2 = makeEvent({ id: generateUuidV7(t0 + 3000), timestamp: t0 + 3000, model: 'gemini-2.5-flash', cache_read_tokens: 0 });

      db.insertEvent(e1, {
        requestBody: makeGeminiReq([{ role: 'user', text: 'Turn 1' }]),
        responseBody: '{}',
      });
      db.insertEvent(side, {
        requestBody: makeGeminiReq([{ role: 'user', text: 'Unrelated side call' }], 'other sys'),
        responseBody: '{}',
      });
      db.insertEvent(e2, {
        requestBody: makeGeminiReq([
          { role: 'user', text: 'Turn 1' },
          { role: 'model', text: 'Reply 1' },
          { role: 'user', text: 'Turn 2' },
        ]),
        responseBody: '{}',
      });

      const res = linkConversations(db, { relink: true });
      expect(res.newConvs).toBe(2);
      expect(res.linkedConvs).toBe(1);

      const r1 = db.getRequestById(e1.id);
      const rSide = db.getRequestById(side.id);
      const r2 = db.getRequestById(e2.id);
      expect(r1?.conv_id).toBeTruthy();
      expect(r2?.conv_id).toBe(r1?.conv_id);
      expect(rSide?.conv_id).not.toBe(r1?.conv_id);
    } finally {
      db.close();
    }
  });

  it('skips rows with null token usage or missing request_refs', () => {
    const db = new HeimdallDB(':memory:');
    try {
      const t0 = 1_700_000_000_000;
      const nullTokens = makeEvent({
        id: generateUuidV7(t0 + 1000),
        timestamp: t0 + 1000,
        input_tokens: null,
        output_tokens: null,
        cache_read_tokens: null,
      });
      const noRefs = makeEvent({ id: generateUuidV7(t0 + 2000), timestamp: t0 + 2000 });

      db.insertEvent(nullTokens, {
        requestBody: makeGeminiReq([{ role: 'user', text: 'ignored' }]),
        responseBody: '{}',
      });
      db.insertEvent(noRefs);

      const res = linkConversations(db, { relink: true });
      expect(res.processed).toBe(2);
      expect(res.newConvs).toBe(0);
      expect(res.skipped).toBe(2);
      expect(db.getRequestById(nullTokens.id)?.conv_id).toBeNull();
      expect(db.getRequestById(noRefs.id)?.conv_id).toBeNull();
    } finally {
      db.close();
    }
  });

  it('assigns conv_id in realtime on ingest and preserves native conv_id across compaction', () => {
    const db = new HeimdallDB(':memory:');
    try {
      const t0 = 1_700_000_000_000;
      const e1 = makeEvent({ id: generateUuidV7(t0 + 1000), timestamp: t0 + 1000, cache_read_tokens: 0 });
      const e2 = makeEvent({ id: generateUuidV7(t0 + 2000), timestamp: t0 + 2000, cache_read_tokens: 0 });
      const side = makeEvent({ id: generateUuidV7(t0 + 3000), timestamp: t0 + 3000, cache_read_tokens: 0 });

      db.insertEvent(e1, {
        requestBody: makeGeminiReq([{ role: 'user', text: 'Turn 1' }]),
        responseBody: '{}',
      });
      db.insertEvent(e2, {
        requestBody: makeGeminiReq([
          { role: 'user', text: 'Turn 1' },
          { role: 'model', text: 'Reply 1' },
          { role: 'user', text: 'Turn 2' },
        ]),
        responseBody: '{}',
      });
      db.insertEvent(side, {
        requestBody: makeGeminiReq([{ role: 'user', text: 'Different chat' }], 'other sys'),
        responseBody: '{}',
      });

      const r1 = db.getRequestById(e1.id)!;
      const r2 = db.getRequestById(e2.id)!;
      const rSide = db.getRequestById(side.id)!;
      expect(r1.conv_id).toBeTruthy();
      expect(r2.conv_id).toBe(r1.conv_id);
      expect(rSide.conv_id).toBeTruthy();
      expect(rSide.conv_id).not.toBe(r1.conv_id);

      // Native conv_id survives context compaction without prefix matching
      const nativePre = makeEvent({
        id: generateUuidV7(t0 + 4000),
        timestamp: t0 + 4000,
        conv_id: 'native-sess-42',
      });
      const nativePostCompact = makeEvent({
        id: generateUuidV7(t0 + 5000),
        timestamp: t0 + 5000,
        conv_id: 'native-sess-42',
        is_compacted: true,
      });
      db.insertEvent(nativePre, {
        requestBody: makeGeminiReq([{ role: 'user', text: 'Original prompt' }]),
        responseBody: '{}',
      });
      db.insertEvent(nativePostCompact, {
        requestBody: makeGeminiReq([{ role: 'user', text: '<CONTEXT_SUMMARY>summarized</CONTEXT_SUMMARY>' }]),
        responseBody: '{}',
      });
      expect(db.getRequestById(nativePre.id)?.conv_id).toBe('native-sess-42');
      expect(db.getRequestById(nativePostCompact.id)?.conv_id).toBe('native-sess-42');
    } finally {
      db.close();
    }
  });
});
