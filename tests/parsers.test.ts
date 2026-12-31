import { describe, expect, it } from 'vitest';
import {
  createDefaultRegistry,
  detectClientHint,
  TokenNormalizerRegistry,
  type TokenNormalizerPlugin,
} from '../src/parsers/index.js';
import type { RawExchange } from '../src/proxy/forward.js';

function makeExchange(partial: Partial<RawExchange>): RawExchange {
  return {
    routingMode: 'reverse',
    method: 'POST',
    url: 'https://api.openai.com/v1/chat/completions',
    host: 'api.openai.com',
    sanitizedPath: '/v1/chat/completions',
    requestHeaders: {},
    requestBody: Buffer.from('{}'),
    requestTruncated: false,
    requestBytes: 2,
    statusCode: 200,
    responseHeaders: { 'content-type': 'application/json' },
    responseBody: Buffer.from('{}'),
    responseTruncated: false,
    responseBytes: 2,
    startTime: 1000,
    firstByteTime: 1050,
    endTime: 1200,
    errorMessage: null,
    ...partial,
  };
}

describe('TokenNormalizerRegistry & Providers', () => {
  it('normalizes OpenAI chat completion JSON with cached and reasoning tokens', () => {
    const registry = createDefaultRegistry();
    const ev = registry.normalize(
      makeExchange({
        requestBody: Buffer.from(
          JSON.stringify({
            model: 'gpt-4o',
            messages: [{ role: 'user', content: 'hello world' }],
            tools: [{ type: 'function', function: { name: 'ping' } }],
            max_tokens: 1024,
            temperature: 0.2,
          }),
        ),
        responseBody: Buffer.from(
          JSON.stringify({
            model: 'gpt-4o-2024-08-06',
            choices: [{ finish_reason: 'stop' }],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 50,
              total_tokens: 150,
              prompt_tokens_details: { cached_tokens: 40 },
              completion_tokens_details: { reasoning_tokens: 10 },
            },
          }),
        ),
      }),
    );

    expect(ev.provider).toBe('openai');
    expect(ev.model).toBe('gpt-4o-2024-08-06');
    expect(ev.input_tokens).toBe(100);
    expect(ev.output_tokens).toBe(50);
    expect(ev.cache_read_tokens).toBe(40);
    expect(ev.reasoning_tokens).toBe(10);
    expect(ev.total_tokens).toBe(150);
    expect(ev.context_messages_count).toBe(1);
    expect(ev.context_chars).toBe(11);
    expect(ev.tools_count).toBe(1);
    expect(ev.ttft_ms).toBe(50);
    expect(ev.latency_ms).toBe(200);
    expect(ev.stop_reason).toBe('stop');
  });

  it('keeps usage null for OpenAI SSE stream without include_usage', () => {
    const registry = createDefaultRegistry();
    const ev = registry.normalize(
      makeExchange({
        requestBody: Buffer.from(JSON.stringify({ model: 'gpt-4o', stream: true, messages: [] })),
        responseHeaders: { 'content-type': 'text/event-stream' },
        responseBody: Buffer.from(
          'data: {"model":"gpt-4o","choices":[{"delta":{"content":"hi"}}]}\n\n' +
            'data: {"model":"gpt-4o","choices":[{"finish_reason":"stop"}]}\n\n' +
            'data: [DONE]\n\n',
        ),
      }),
    );

    expect(ev.stream).toBe(true);
    expect(ev.input_tokens).toBeNull();
    expect(ev.output_tokens).toBeNull();
    expect(ev.total_tokens).toBeNull();
    expect(ev.stop_reason).toBe('stop');
  });

  it('normalizes OpenAI Responses API SSE (response.completed)', () => {
    const registry = createDefaultRegistry();
    const ev = registry.normalize(
      makeExchange({
        sanitizedPath: '/v1/responses',
        requestBody: Buffer.from(JSON.stringify({ model: 'o3-mini', input: 'hi', stream: true })),
        responseHeaders: { 'content-type': 'text/event-stream' },
        responseBody: Buffer.from(
          'event: response.completed\n' +
            'data: {"type":"response.completed","response":{"model":"o3-mini","usage":{"input_tokens":20,"output_tokens":30,"total_tokens":50,"output_tokens_details":{"reasoning_tokens":15}}}}\n\n',
        ),
      }),
    );

    expect(ev.input_tokens).toBe(20);
    expect(ev.output_tokens).toBe(30);
    expect(ev.reasoning_tokens).toBe(15);
    expect(ev.total_tokens).toBe(50);
  });

  it('normalizes Anthropic SSE messages with cache_creation and cache_read without overwriting input_tokens', () => {
    const registry = createDefaultRegistry();
    const ev = registry.normalize(
      makeExchange({
        host: 'api.anthropic.com',
        sanitizedPath: '/v1/messages',
        requestHeaders: { 'user-agent': 'claude-code/1.0.0', 'anthropic-version': '2023-06-01' },
        requestBody: Buffer.from(
          JSON.stringify({
            model: 'claude-3-7-sonnet-20250219',
            stream: true,
            system: 'Be concise.',
            messages: [{ role: 'user', content: 'ping' }],
          }),
        ),
        responseHeaders: { 'content-type': 'text/event-stream' },
        responseBody: Buffer.from(
          'event: message_start\n' +
            'data: {"type":"message_start","message":{"model":"claude-3-7-sonnet-20250219","usage":{"input_tokens":120,"cache_creation_input_tokens":80,"cache_read_input_tokens":400,"output_tokens":1}}}\n\n' +
            'event: message_delta\n' +
            'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":65}}\n\n',
        ),
      }),
    );

    expect(ev.provider).toBe('anthropic');
    expect(ev.client_hint).toBe('claude-code');
    expect(ev.input_tokens).toBe(120);
    expect(ev.cache_write_tokens).toBe(80);
    expect(ev.cache_read_tokens).toBe(400);
    expect(ev.output_tokens).toBe(65);
    expect(ev.total_tokens).toBe(120 + 80 + 400 + 65);
    expect(ev.stop_reason).toBe('end_turn');
  });

  it('normalizes Gemini streamGenerateContent SSE taking final usageMetadata', () => {
    const registry = createDefaultRegistry();
    const ev = registry.normalize(
      makeExchange({
        host: 'generativelanguage.googleapis.com',
        sanitizedPath: '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=REDACTED',
        requestBody: Buffer.from(
          JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
          }),
        ),
        responseHeaders: { 'content-type': 'text/event-stream' },
        responseBody: Buffer.from(
          'data: {"usageMetadata":{"promptTokenCount":50,"candidatesTokenCount":5,"totalTokenCount":55}}\n\n' +
            'data: {"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":50,"candidatesTokenCount":25,"thoughtsTokenCount":12,"cachedContentTokenCount":10,"totalTokenCount":87}}\n\n',
        ),
      }),
    );

    expect(ev.provider).toBe('gemini');
    expect(ev.model).toBe('gemini-2.5-pro');
    expect(ev.input_tokens).toBe(50);
    expect(ev.output_tokens).toBe(25);
    expect(ev.reasoning_tokens).toBe(12);
    expect(ev.cache_read_tokens).toBe(10);
    expect(ev.total_tokens).toBe(87);
    expect(ev.stop_reason).toBe('STOP');
  });

  it('normalizes Cloud Code /v1internal:streamGenerateContent SSE envelope', () => {
    const registry = createDefaultRegistry();
    const ev = registry.normalize(
      makeExchange({
        host: 'daily-cloudcode-pa.googleapis.com',
        sanitizedPath: '/v1internal:streamGenerateContent?alt=sse',
        requestBody: Buffer.from(
          JSON.stringify({
            model: 'gemini-4-hydrogen-medium',
            request: {
              contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
              generationConfig: { maxOutputTokens: 2048, temperature: 0.5 },
            },
          }),
        ),
        responseHeaders: { 'content-type': 'text/event-stream' },
        responseBody: Buffer.from(
          'data: {"response":{"candidates":[{"finishReason":"STOP"}],"modelVersion":"gemini-4-hydrogen-medium","usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":40,"cachedContentTokenCount":20,"thoughtsTokenCount":15,"totalTokenCount":155}}}\n\n',
        ),
      }),
    );

    expect(ev.provider).toBe('gemini');
    expect(ev.model).toBe('gemini-4-hydrogen-medium');
    expect(ev.context_messages_count).toBe(1);
    expect(ev.input_tokens).toBe(100);
    expect(ev.output_tokens).toBe(40);
    expect(ev.cache_read_tokens).toBe(20);
    expect(ev.reasoning_tokens).toBe(15);
    expect(ev.total_tokens).toBe(155);
    expect(ev.stop_reason).toBe('STOP');
  });

  it('supports registering a custom TokenNormalizerPlugin into the main flow', () => {
    const registry = new TokenNormalizerRegistry();
    const customPlugin: TokenNormalizerPlugin = {
      name: 'custom-llm',
      provider: 'custom-llm',
      matches: (ctx) => ctx.host === 'llm.internal.local',
      parseRequest: () => ({ model: 'internal-70b', stream: false }),
      parseResponse: () => ({
        input_tokens: 10,
        output_tokens: 20,
        cache_read_tokens: null,
        cache_write_tokens: null,
        reasoning_tokens: null,
        total_tokens: 30,
        stop_reason: 'done',
      }),
    };

    registry.register(customPlugin);
    const ev = registry.normalize(makeExchange({ host: 'llm.internal.local' }));
    expect(ev.provider).toBe('custom-llm');
    expect(ev.model).toBe('internal-70b');
    expect(ev.total_tokens).toBe(30);
  });

  it('extracts model/stream via regex fallback when request exceeds 50 MB cap', () => {
    const registry = createDefaultRegistry();
    const ev = registry.normalize(
      makeExchange({
        requestTruncated: true,
        requestBody: Buffer.from('{"model":"gpt-4.1","stream":true,"messages":[{"content":"truncated'),
      }),
    );
    expect(ev.model).toBe('gpt-4.1');
    expect(ev.stream).toBe(true);
  });

  it('extracts prompts, strips volatile wrappers for first_prompt_hash, and flags compaction', () => {
    const registry = createDefaultRegistry();
    const ev1 = registry.normalize(
      makeExchange({
        host: 'daily-cloudcode-pa.googleapis.com',
        sanitizedPath: '/v1internal:streamGenerateContent?alt=sse',
        requestBody: Buffer.from(
          JSON.stringify({
            model: 'gemini-4-hydrogen',
            request: {
              contents: [
                {
                  role: 'user',
                  parts: [
                    {
                      text: '<user_rules>rules v1</user_rules><USER_REQUEST>Explain token caching</USER_REQUEST><ADDITIONAL_METADATA>time=10:00</ADDITIONAL_METADATA>',
                    },
                  ],
                },
                { role: 'model', parts: [{ text: 'Caching reuses prefixes.' }] },
                { role: 'user', parts: [{ text: 'Give an example' }] },
              ],
            },
          }),
        ),
      }),
    );

    const ev2 = registry.normalize(
      makeExchange({
        host: 'daily-cloudcode-pa.googleapis.com',
        sanitizedPath: '/v1internal:streamGenerateContent?alt=sse',
        requestBody: Buffer.from(
          JSON.stringify({
            model: 'gemini-4-hydrogen',
            request: {
              contents: [
                {
                  role: 'user',
                  parts: [
                    {
                      text: '<user_rules>rules v2 updated</user_rules><USER_REQUEST>  Explain   token caching </USER_REQUEST><ADDITIONAL_METADATA>time=10:05</ADDITIONAL_METADATA>',
                    },
                  ],
                },
              ],
            },
          }),
        ),
      }),
    );

    expect(ev1.conv_tag).toBeNull();
    expect(ev1.conv_id).toBeNull();
    expect(ev1.first_prompt_text).toBe('Explain token caching');
    expect(ev1.prompt_text).toBe('Give an example');
    expect(ev1.context_text).toBeUndefined();
    expect(ev1.is_compacted).toBe(false);
    expect(ev1.first_prompt_hash).toBeTruthy();
    expect(ev2.first_prompt_hash).toBe(ev1.first_prompt_hash);

    const compacted = registry.normalize(
      makeExchange({
        host: 'daily-cloudcode-pa.googleapis.com',
        sanitizedPath: '/v1internal:streamGenerateContent?alt=sse',
        requestBody: Buffer.from(
          JSON.stringify({
            model: 'gemini-4-hydrogen',
            request: {
              contents: [
                {
                  role: 'user',
                  parts: [{ text: '<CONTEXT_SUMMARY>prior turns</CONTEXT_SUMMARY><USER_REQUEST>continue</USER_REQUEST>' }],
                },
              ],
            },
          }),
        ),
      }),
    );
    expect(compacted.is_compacted).toBe(true);
  });

  it('detects client hints from headers', () => {
    expect(detectClientHint({ 'x-proxy-client': 'Antigravity' })).toBe('antigravity');
    expect(detectClientHint({ 'user-agent': 'codex-cli/0.2.0' })).toBe('codex');
    expect(detectClientHint({ 'user-agent': 'curl/8.7.1' })).toBe('curl');
  });

  it('extracts native conv_id from headers or request JSON when present', () => {
    const registry = createDefaultRegistry();
    const fromHeader = registry.normalize(
      makeExchange({
        requestHeaders: { 'x-conversation-id': 'hdr-conv-123' },
        requestBody: Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })),
      }),
    );
    expect(fromHeader.conv_id).toBe('hdr-conv-123');

    const fromBody = registry.normalize(
      makeExchange({
        requestBody: Buffer.from(
          JSON.stringify({
            session_id: 'body-sess-456',
            messages: [{ role: 'user', content: '<CONTEXT_SUMMARY>compacted</CONTEXT_SUMMARY>' }],
          }),
        ),
      }),
    );
    expect(fromBody.conv_id).toBe('body-sess-456');
    expect(fromBody.is_compacted).toBe(true);
  });
});
