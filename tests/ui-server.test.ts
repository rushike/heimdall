import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { HeimdallDB } from '../src/db/sqlite.js';
import { startUiServer } from '../src/ui/server.js';

describe('UI server', () => {
  it('serves built dashboard, /api/timeseries, and blocks traversal', async () => {
    const db = new HeimdallDB(':memory:');
    const config = { ...loadConfig(), host: '127.0.0.1', uiPort: 0 };
    const ui = await startUiServer(config, db);
    const baseUrl = `http://127.0.0.1:${ui.port}`;

    try {
      const tsRes = await fetch(`${baseUrl}/api/timeseries?sinceSec=3600`);
      expect(tsRes.status).toBe(200);
      const tsBody = (await tsRes.json()) as { sinceMs: number; points: unknown[] };
      expect(tsBody).not.toHaveProperty('bucketMs');
      expect(Array.isArray(tsBody.points)).toBe(true);

      const travRes = await fetch(`${baseUrl}/%2e%2e/package.json`);
      expect(travRes.status).toBe(404);

      const missingDelta = await fetch(`${baseUrl}/api/requests/nonexistent/delta`);
      expect(missingDelta.status).toBe(404);
    } finally {
      await ui.close();
      db.close();
    }
  });

  it('serves /api/requests/:id/delta for stored requests', async () => {
    const db = new HeimdallDB(':memory:');
    const now = Date.now();
    db.insertEvent(
      {
        id: '01950000-0000-7000-8000-000000000001',
        timestamp: now,
        routing_mode: 'mitm',
        client_hint: 'claude-code',
        provider: 'anthropic',
        host: 'api.anthropic.com',
        path: '/v1/messages',
        method: 'POST',
        model: 'claude-sonnet-4',
        stream: false,
        conv_id: 'conv-a',
        conv_tag: null,
        status_code: 200,
        latency_ms: 50,
        ttft_ms: 10,
        input_tokens: 10,
        output_tokens: 20,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        reasoning_tokens: 5,
        total_tokens: 30,
        context_messages_count: 1,
        context_chars: 10,
        tools_count: 0,
        max_tokens: 100,
        temperature: 0,
        request_bytes: 50,
        response_bytes: 50,
        stop_reason: 'end_turn',
        error_message: null,
      },
      {
        requestBody: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
        responseBody: JSON.stringify({
          content: [
            { type: 'thinking', thinking: 'greeting' },
            { type: 'text', text: 'hello!' },
          ],
        }),
      },
    );

    const config = { ...loadConfig(), host: '127.0.0.1', uiPort: 0 };
    const ui = await startUiServer(config, db);
    const baseUrl = `http://127.0.0.1:${ui.port}`;

    try {
      const res = await fetch(`${baseUrl}/api/requests/01950000-0000-7000-8000-000000000001/delta`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        has_response_reasoning: boolean;
        response_blocks: Array<{ kind: string; text: string }>;
      };
      expect(body.has_response_reasoning).toBe(true);
      expect(body.response_blocks.map((b) => b.kind)).toEqual(['thinking', 'assistant_text']);

      const reasoningRes = await fetch(
        `${baseUrl}/api/requests/01950000-0000-7000-8000-000000000001/reasoning`,
      );
      expect(reasoningRes.status).toBe(200);
      const reasoningBody = (await reasoningRes.json()) as {
        reasoning_summary: string | null;
        chars: number;
      };
      expect(reasoningBody.reasoning_summary).toBe('greeting');
      expect(reasoningBody.chars).toBe('greeting'.length);

      const missingRes = await fetch(`${baseUrl}/api/requests/does-not-exist/reasoning`);
      expect(missingRes.status).toBe(404);
    } finally {
      await ui.close();
      db.close();
    }
  });

  it('returns 400 for malformed percent-encoding and 403 for non-loopback Host header', async () => {
    const http = await import('node:http');
    const db = new HeimdallDB(':memory:');
    const ui = await startUiServer(
      {
        host: '127.0.0.1',
        proxyPort: 0,
        uiPort: 0,
        dataDir: ':memory:',
        captureBodies: true,
        cdcThresholdBytes: 16384,
        responseCdcThresholdBytes: 16384,
        maxInspectBytes: 1024 * 1024,
        llmHosts: [],
      },
      db,
    );

    try {
      const badUriStatus = await new Promise<number>((resolve, reject) => {
        const req = http.get(
          { host: '127.0.0.1', port: ui.port, path: '/api/requests/%E0%A4%A' },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
      });
      expect(badUriStatus).toBe(400);

      const rebindStatus = await new Promise<number>((resolve, reject) => {
        const req = http.get(
          {
            host: '127.0.0.1',
            port: ui.port,
            path: '/api/stats',
            headers: { Host: 'evil.example.com' },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
      });
      expect(rebindStatus).toBe(403);
    } finally {
      await ui.close();
      db.close();
    }
  });
});
