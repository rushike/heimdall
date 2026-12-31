import { describe, expect, it } from 'vitest';
import { HeimdallDB } from '../src/db/sqlite.js';
import { extractAssistantText } from '../src/parsers/context.js';
import {
  computeTurnDelta,
  diffBlockPrefix,
  extractReasoningSummary,
  parseStructuredRequestBlocks,
  parseStructuredResponseBlocks,
} from '../src/parsers/turns.js';
import type { TrackedEvent } from '../src/parsers/types.js';
import { generateUuidV7 } from '../src/utils/uuidv7.js';

function makeEvent(overrides: Partial<TrackedEvent> = {}): TrackedEvent {
  const ts = overrides.timestamp ?? Date.now();
  return {
    id: overrides.id ?? generateUuidV7(ts),
    timestamp: ts,
    routing_mode: 'mitm',
    client_hint: 'claude-code',
    provider: 'anthropic',
    host: 'api.anthropic.com',
    path: '/v1/messages',
    method: 'POST',
    model: 'claude-sonnet-4',
    stream: false,
    conv_id: null,
    conv_tag: null,
    status_code: 200,
    latency_ms: 100,
    ttft_ms: 20,
    input_tokens: 100,
    output_tokens: 50,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 10,
    total_tokens: 150,
    context_messages_count: 1,
    context_chars: 10,
    tools_count: 1,
    max_tokens: 1024,
    temperature: 0,
    request_bytes: 100,
    response_bytes: 100,
    stop_reason: 'end_turn',
    error_message: null,
    ...overrides,
  };
}

describe('structured turn parser', () => {
  it('parses Anthropic thinking, redacted_thinking, tool_use, and tool_result in request and SSE response', () => {
    const req = Buffer.from(
      JSON.stringify({
        system: 'You are helpful.',
        messages: [
          { role: 'user', content: 'Check the file' },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'I should read package.json first.' },
              { type: 'redacted_thinking', data: 'abc123encrypted' },
              { type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'package.json' } },
            ],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '{"name":"heimdall"}' }],
          },
        ],
      }),
    );

    const blocks = parseStructuredRequestBlocks('anthropic', req);
    expect(blocks.map((b) => b.kind)).toEqual([
      'system',
      'user',
      'thinking',
      'redacted_thinking',
      'tool_call',
      'tool_result',
    ]);
    expect(blocks[2]?.text).toBe('I should read package.json first.');
    expect(blocks[3]?.redacted).toBe(true);
    expect(blocks[4]?.label).toBe('read_file');

    const sse = Buffer.from(
      [
        'event: content_block_start',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
        '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Now summarizing"}}',
        '',
        'event: content_block_start',
        'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","name":"write_file"}}',
        '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"ok\\":true}"}}',
        '',
        'event: content_block_start',
        'data: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}',
        '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"Done!"}}',
        '',
      ].join('\n'),
    );

    const resBlocks = parseStructuredResponseBlocks('anthropic', sse, true);
    expect(resBlocks.map((b) => b.kind)).toEqual(['thinking', 'tool_call', 'assistant_text']);
    expect(resBlocks[0]?.text).toBe('Now summarizing');
    expect(resBlocks[1]?.label).toBe('write_file');
    expect(resBlocks[2]?.text).toBe('Done!');
  });

  it('parses OpenAI Chat Completions reasoning_content and tool_calls', () => {
    const req = Buffer.from(
      JSON.stringify({
        messages: [
          { role: 'user', content: 'List files' },
          {
            role: 'assistant',
            reasoning_content: 'Need to run ls.',
            tool_calls: [{ id: 'c1', function: { name: 'run_cmd', arguments: '{"cmd":"ls"}' } }],
          },
          { role: 'tool', name: 'run_cmd', content: 'README.md' },
        ],
      }),
    );

    const blocks = parseStructuredRequestBlocks('openai', req);
    expect(blocks.map((b) => b.kind)).toEqual(['user', 'thinking', 'tool_call', 'tool_result']);
    expect(blocks[1]?.text).toBe('Need to run ls.');

    const sse = Buffer.from(
      [
        'data: {"choices":[{"delta":{"reasoning_content":"Step 1. "}}]}',
        '',
        'data: {"choices":[{"delta":{"reasoning_content":"Step 2."}}]}',
        '',
        'data: {"choices":[{"delta":{"content":"All set."}}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n'),
    );
    const resBlocks = parseStructuredResponseBlocks('openai', sse, true);
    expect(resBlocks.map((b) => b.kind)).toEqual(['thinking', 'assistant_text']);
    expect(resBlocks[0]?.text).toBe('Step 1. Step 2.');
    expect(resBlocks[1]?.text).toBe('All set.');
  });

  it('parses OpenAI Responses API reasoning summary and function_call items', () => {
    const req = Buffer.from(
      JSON.stringify({
        instructions: 'Be concise',
        input: [
          { role: 'user', content: 'Hi' },
          { type: 'reasoning', summary: [{ text: 'Thinking briefly.' }] },
          { type: 'function_call', name: 'lookup', arguments: '{"id":1}', call_id: 'call_1' },
          { type: 'function_call_output', call_id: 'call_1', output: '{"found":true}' },
        ],
      }),
    );

    const blocks = parseStructuredRequestBlocks('openai', req);
    expect(blocks.map((b) => b.kind)).toEqual(['system', 'user', 'thinking', 'tool_call', 'tool_result']);

    const sse = Buffer.from(
      [
        'data: {"type":"response.reasoning_summary_text.delta","delta":"Checking..."}',
        '',
        'data: {"type":"response.output_text.delta","delta":"Result ready"}',
        '',
      ].join('\n'),
    );
    const resBlocks = parseStructuredResponseBlocks('openai', sse, true);
    expect(resBlocks.map((b) => b.kind)).toEqual(['thinking', 'assistant_text']);
  });

  it('separates Gemini thought: true from extractAssistantText and surfaces it in turn blocks', () => {
    const res = Buffer.from(
      JSON.stringify({
        response: {
          candidates: [
            {
              content: {
                parts: [
                  { thought: true, text: 'Internal plan here.' },
                  { functionCall: { name: 'search', args: { q: 'heimdall' } } },
                  { text: 'Visible answer.' },
                ],
              },
            },
          ],
        },
      }),
    );

    expect(extractAssistantText('gemini', res, false)).toBe('Visible answer.');
    const blocks = parseStructuredResponseBlocks('gemini', res, false);
    expect(blocks.map((b) => b.kind)).toEqual(['thinking', 'tool_call', 'assistant_text']);
    expect(blocks[0]?.text).toBe('Internal plan here.');
  });

  it('computes turn delta via conv_id and prefix fallback', () => {
    const db = new HeimdallDB(':memory:');
    try {
      const baseTs = 1_700_000_000_000;
      const id1 = generateUuidV7(baseTs);
      const id2 = generateUuidV7(baseTs + 1000);
      const id3 = generateUuidV7(baseTs + 2000);

      const req1 = JSON.stringify({
        system: 'sys',
        messages: [{ role: 'user', content: 'Fix bug' }],
      });
      const req2 = JSON.stringify({
        system: 'sys',
        messages: [
          { role: 'user', content: 'Fix bug' },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Let me inspect logs' },
              { type: 'tool_use', id: 't1', name: 'read_log', input: {} },
            ],
          },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'boom' }] },
        ],
      });
      const res2 = JSON.stringify({
        content: [
          { type: 'thinking', thinking: 'Found root cause!' },
          { type: 'text', text: 'Fixed it.' },
        ],
      });

      db.insertEvent(makeEvent({ id: id1, timestamp: baseTs, conv_id: 'conv-1' }), {
        requestBody: req1,
        responseBody: '{}',
      });
      db.insertEvent(makeEvent({ id: id2, timestamp: baseTs + 1000, conv_id: 'conv-1' }), {
        requestBody: req2,
        responseBody: res2,
      });

      const delta = computeTurnDelta(db, id2);
      expect(delta).not.toBeNull();
      expect(delta!.match_mode).toBe('conv_id');
      expect(delta!.prev_request_id).toBe(id1);
      expect(delta!.common_prefix_blocks).toBe(2);
      expect(delta!.new_request_blocks.map((b) => b.kind)).toEqual(['thinking', 'tool_call', 'tool_result']);
      expect(delta!.has_new_reasoning).toBe(true);
      expect(delta!.has_response_reasoning).toBe(true);
      expect(delta!.response_blocks.map((b) => b.kind)).toEqual(['thinking', 'assistant_text']);

      // Unlinked fallback matching
      const req3 = JSON.stringify({
        system: 'sys',
        messages: [
          { role: 'user', content: 'Fix bug' },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Let me inspect logs' },
              { type: 'tool_use', id: 't1', name: 'read_log', input: {} },
            ],
          },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'boom' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'Checking tests' }] },
        ],
      });
      db.insertEvent(
        makeEvent({ id: id3, timestamp: baseTs + 2000, conv_id: null }),
        {
          requestBody: req3,
          responseBody: '{}',
        },
        { autoLinkConv: false },
      );

      const fallbackDelta = computeTurnDelta(db, id3);
      expect(fallbackDelta!.match_mode).toBe('prefix_fallback');
      expect(fallbackDelta!.prev_request_id).toBe(id2);
      expect(fallbackDelta!.new_request_blocks).toHaveLength(1);
      expect(fallbackDelta!.new_request_blocks[0]?.text).toBe('Checking tests');
    } finally {
      db.close();
    }
  });

  it('diffs common prefixes cleanly', () => {
    const a = parseStructuredRequestBlocks(
      'openai',
      Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })),
    );
    const b = parseStructuredRequestBlocks(
      'openai',
      Buffer.from(
        JSON.stringify({
          messages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', reasoning_content: 'hmm', content: 'hello' },
          ],
        }),
      ),
    );
    const diff = diffBlockPrefix(a, b);
    expect(diff.prefixLen).toBe(1);
    expect(diff.added.map((x) => x.kind)).toEqual(['thinking', 'assistant_text']);
  });

  it('extracts readable reasoning summaries and skips redacted blobs', () => {
    const anthropic = JSON.stringify({
      content: [
        { type: 'thinking', thinking: 'First step' },
        { type: 'redacted_thinking', data: 'abc123encrypted' },
        { type: 'thinking', thinking: 'Second step' },
        { type: 'text', text: 'Final answer' },
      ],
    });
    expect(extractReasoningSummary('anthropic', anthropic, false)).toBe('First step\n\nSecond step');

    const openaiResponses = JSON.stringify({
      output: [
        { type: 'reasoning', encrypted_content: 'opaque-blob' },
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Checked edge cases' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done' }] },
      ],
    });
    expect(extractReasoningSummary('openai', openaiResponses, false)).toBe('Checked edge cases');

    const gemini = JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              { thought: true, text: 'Planning fix' },
              { thoughtSignature: 'sig-xyz' },
              { text: 'Here is the fix' },
            ],
          },
        },
      ],
    });
    expect(extractReasoningSummary('gemini', gemini, false)).toBe('Planning fix');

    expect(extractReasoningSummary('openai', JSON.stringify({ output: [] }), false)).toBeNull();
  });

  it('stores reasoning_summary_refs deduplicated, searchable, and GC-safe without touching request_refs', () => {
    const db = new HeimdallDB(':memory:');
    try {
      const baseTs = Date.now();
      const id1 = generateUuidV7(baseTs);
      const id2 = generateUuidV7(baseTs + 1000);
      const id3 = generateUuidV7(baseTs + 2000);

      const reqPayload = JSON.stringify({ messages: [{ role: 'user', content: 'Explain X' }] });
      const resWithThinking = JSON.stringify({
        content: [
          { type: 'thinking', thinking: 'Shared reasoning alpha' },
          { type: 'text', text: 'Answer' },
        ],
      });

      db.insertEvent(makeEvent({ id: id1, timestamp: baseTs }), {
        requestBody: reqPayload,
        responseBody: resWithThinking,
      });
      db.insertEvent(makeEvent({ id: id2, timestamp: baseTs + 1000 }), {
        requestBody: reqPayload,
        responseBody: resWithThinking,
      });
      // Works even when captureBodies is false (requestBody/responseBody omitted)
      db.insertEvent(makeEvent({ id: id3, timestamp: baseTs + 2000 }), {
        requestBody: null,
        responseBody: null,
        reasoningSummary: 'Summary without raw body',
      });

      const r1 = db.getRequestById(id1)!;
      expect(r1.reasoning_summary).toBe('Shared reasoning alpha');
      expect(r1.reasoning_summary_chars).toBe('Shared reasoning alpha'.length);
      expect(r1.request_body).toBe(reqPayload);

      const r3 = db.getReasoningSummary(id3)!;
      expect(r3.reasoning_summary).toBe('Summary without raw body');
      expect(r3.chars).toBe('Summary without raw body'.length);
      expect(db.getRequestById(id3)!.request_body).toBeNull();

      const hits = db.searchText('Shared reasoning alpha');
      expect(hits.some((h) => h.request_id === id1 && h.fields.includes('reasoning_summary'))).toBe(
        true,
      );

      // Deduplicated chunks: GC keeps all reachable chunks
      const gcDry = db.gcChunks({ dryRun: true });
      expect(gcDry.deleted_loose_chunks).toBe(0);
    } finally {
      db.close();
    }
  });
});
