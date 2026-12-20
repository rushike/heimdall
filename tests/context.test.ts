import { describe, expect, it } from 'vitest';
import { HeimdallDB } from '../src/db/sqlite.js';
import type { TrackedEvent } from '../src/parsers/types.js';
import { generateUuidV7 } from '../src/utils/uuidv7.js';

function makeEvent(overrides: Partial<TrackedEvent>): TrackedEvent {
  const ts = overrides.timestamp ?? 1_700_000_000_000;
  return {
    id: overrides.id ?? generateUuidV7(ts),
    timestamp: ts,
    routing_mode: 'mitm',
    client_hint: 'test',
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
    context_messages_count: 1,
    context_chars: 5,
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

describe('getEntireContext', () => {
  it('extracts Gemini Cloud Code context and SSE assistant text on demand', () => {
    const db = new HeimdallDB(':memory:');
    try {
      const ev = makeEvent({ provider: 'gemini', stream: true });
      const reqBody = JSON.stringify({
        model: 'gemini-2.5-pro',
        request: {
          systemInstruction: { parts: [{ text: 'Be concise.' }] },
          contents: [
            { role: 'user', parts: [{ text: 'What is 2+2?' }] },
          ],
        },
      });
      const resBody = [
        'data: ' + JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: '4' }] } }] } }),
        'data: ' + JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: '!' }] } }] } }),
      ].join('\n\n');

      db.insertEvent(ev, { requestBody: reqBody, responseBody: resBody });

      const ctx = db.getEntireContext(ev.id);
      expect(ctx).not.toBeNull();
      expect(ctx?.context_text).toContain('[system]\nBe concise.');
      expect(ctx?.context_text).toContain('[user]\nWhat is 2+2?');
      expect(ctx?.prompt_text).toBe('What is 2+2?');
      expect(ctx?.assistant_text).toBe('4!');
      expect(ctx?.message_blocks).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it('extracts OpenAI chat context and non-streaming assistant text', () => {
    const db = new HeimdallDB(':memory:');
    try {
      const ev = makeEvent({ provider: 'openai', stream: false });
      const reqBody = JSON.stringify({
        model: 'gpt-4o',
        messages: [
          { role: 'system', content: 'System rules' },
          { role: 'user', content: 'Say hi' },
        ],
      });
      const resBody = JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'Hello there!' } }],
      });

      db.insertEvent(ev, { requestBody: reqBody, responseBody: resBody });

      const ctx = db.getEntireContext(ev.id);
      expect(ctx?.context_text).toContain('[system]\nSystem rules');
      expect(ctx?.context_text).toContain('[user]\nSay hi');
      expect(ctx?.assistant_text).toBe('Hello there!');
    } finally {
      db.close();
    }
  });

  it('extracts Anthropic messages context and streaming assistant text', () => {
    const db = new HeimdallDB(':memory:');
    try {
      const ev = makeEvent({ provider: 'anthropic', stream: true });
      const reqBody = JSON.stringify({
        model: 'claude-3-7-sonnet',
        system: 'Helpful assistant',
        messages: [{ role: 'user', content: 'Ping' }],
      });
      const resBody = [
        'event: content_block_delta',
        'data: ' + JSON.stringify({ type: 'content_block_delta', delta: { text: 'Po' } }),
        '',
        'event: content_block_delta',
        'data: ' + JSON.stringify({ type: 'content_block_delta', delta: { text: 'ng!' } }),
      ].join('\n');

      db.insertEvent(ev, { requestBody: reqBody, responseBody: resBody });

      const ctx = db.getEntireContext(ev.id);
      expect(ctx?.context_text).toContain('[system]\nHelpful assistant');
      expect(ctx?.context_text).toContain('[user]\nPing');
      expect(ctx?.assistant_text).toBe('Pong!');
    } finally {
      db.close();
    }
  });

  it('returns null when row has no request_refs', () => {
    const db = new HeimdallDB(':memory:');
    try {
      const ev = makeEvent({});
      db.insertEvent(ev);
      expect(db.getEntireContext(ev.id)).toBeNull();
    } finally {
      db.close();
    }
  });
});
