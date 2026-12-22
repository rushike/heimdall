import { describe, expect, it } from 'vitest';
import { HeimdallDB } from '../src/db/sqlite.js';
import type { TrackedEvent } from '../src/parsers/types.js';

const event: TrackedEvent = {
  id: 'request-1',
  timestamp: 1_700_000_000_000,
  routing_mode: 'reverse',
  client_hint: 'test',
  provider: 'openai',
  host: 'api.openai.com',
  path: '/v1/chat/completions',
  method: 'POST',
  model: 'gpt-test',
  stream: true,
  conv_id: null,
  conv_tag: null,
  prompt_text: 'hello',
  first_prompt_text: 'hello',
  first_prompt_hash: '2cf24dba5fb0a30e',
  is_compacted: false,
  status_code: 200,
  latency_ms: 100,
  ttft_ms: 20,
  input_tokens: 10,
  output_tokens: 5,
  cache_read_tokens: null,
  cache_write_tokens: null,
  reasoning_tokens: null,
  total_tokens: 15,
  context_messages_count: 1,
  context_chars: 5,
  tools_count: 0,
  max_tokens: 10,
  temperature: null,
  request_bytes: 20,
  response_bytes: 30,
  stop_reason: 'stop',
  error_message: null,
};

describe('HeimdallDB', () => {
  it('stores raw request/response bodies in chunk store and leaves payloads empty', () => {
    const db = new HeimdallDB(':memory:');
    try {
      db.insertEvent(event, {
        requestBody: '{"messages":[{"role":"user","content":"hello"}]}',
        responseBody: '{"ok":true}',
        requestTruncated: true,
        responseTruncated: false,
      });

      expect(db.getRecentRequests({ limit: 1 })).toMatchObject([
        { id: event.id, stream: true, model: event.model },
      ]);
      expect(db.getRequestById(event.id)).toMatchObject({
        prompt_text: 'hello',
        first_prompt_text: 'hello',
        context_text: null,
        request_body: '{"messages":[{"role":"user","content":"hello"}]}',
        response_body: '{"ok":true}',
        request_truncated: true,
        response_truncated: false,
      });
    } finally {
      db.close();
    }
  });

  it('returns exact timeline points with model/client filtering', () => {
    const db = new HeimdallDB(':memory:');
    try {
      const base = Math.floor(1_700_000_000_000 / 60_000) * 60_000;
      db.insertEvent({ ...event, id: 'r1', timestamp: base, model: 'm1', client_hint: 'c1', input_tokens: 100, output_tokens: 10, cache_read_tokens: 50, reasoning_tokens: 5, total_tokens: 165 });
      db.insertEvent({ ...event, id: 'r2', timestamp: base + 10_000, model: 'm1', client_hint: 'c1', input_tokens: 200, output_tokens: 20, cache_read_tokens: 100, reasoning_tokens: 10, total_tokens: 330 });
      db.insertEvent({ ...event, id: 'r3', timestamp: base + 120_000, model: 'm2', client_hint: 'c2', input_tokens: 50, output_tokens: 5, cache_read_tokens: 0, reasoning_tokens: 0, total_tokens: 55 });

      const all = db.getTimeline({ sinceMs: base });
      expect(all.points).toHaveLength(3);
      expect(all.points[0]).toMatchObject({
        timestamp: base,
        input_tokens: 100,
        output_tokens: 10,
        cache_read_tokens: 50,
        reasoning_tokens: 5,
        total_tokens: 165,
      });
      expect(all.points[1]).toMatchObject({
        timestamp: base + 10_000,
        input_tokens: 200,
        output_tokens: 20,
        cache_read_tokens: 100,
        reasoning_tokens: 10,
        total_tokens: 330,
      });

      const filtered = db.getTimeline({ sinceMs: base, model: 'm2' });
      expect(filtered.points).toHaveLength(1);
      expect(filtered.points[0]).toMatchObject({ timestamp: base + 120_000, input_tokens: 50 });

      const allTime = db.getTimeline({ sinceMs: 0 });
      expect(allTime.points.length).toBeGreaterThanOrEqual(1);

      // Requests across a gap remain separate observations; no empty points are synthesized.
      const day = 86_400_000;
      const nowDay = Math.floor(Date.now() / day) * day;
      db.insertEvent({ ...event, id: 'g1', timestamp: nowDay - 3 * day, input_tokens: 100, total_tokens: 100 });
      db.insertEvent({ ...event, id: 'g2', timestamp: nowDay, input_tokens: 200, total_tokens: 200 });
      const separated = db.getTimeline({ sinceMs: nowDay - 3 * day });
      expect(separated.points).toHaveLength(2);
      expect(separated.points.map((point) => point.timestamp)).toEqual([nowDay - 3 * day, nowDay]);
    } finally {
      db.close();
    }
  });
});
