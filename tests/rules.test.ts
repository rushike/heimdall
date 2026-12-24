import { describe, expect, it } from 'vitest';
import type { MockRule } from '../src/config.js';
import {
  evaluateConnectRules,
  matchMockRule,
  serializeMockResponse,
} from '../src/proxy/rules.js';

describe('mock and restriction rules', () => {
  const rules: MockRule[] = [
    {
      match: 'telemetry.example.com',
      status: 200,
      body: { ok: true },
    },
    {
      match: '*.ads.example.com',
      status: 403,
    },
    {
      match: 'https://api.openai.com/v1/blocked*',
      method: 'POST',
      status: 403,
      body: { error: 'Blocked by Heimdall' },
    },
    {
      match: 'disabled.example.com',
      status: 500,
      enabled: false,
    },
    {
      match: 'plain.example.com',
      status: 200,
      body: 'hello',
    },
    {
      match: 'forced-reject.example.com',
      status: 403,
      body: { error: 'ignored on CONNECT' },
      mitm: false,
    },
  ];

  it('matches exact host, wildcard host, and skips disabled rules', () => {
    expect(matchMockRule(new URL('https://telemetry.example.com/v1/ping'), 'POST', rules)?.status).toBe(200);
    expect(matchMockRule(new URL('https://track.ads.example.com/pixel'), 'GET', rules)?.status).toBe(403);
    expect(matchMockRule(new URL('https://disabled.example.com/'), 'GET', rules)).toBeNull();
    expect(matchMockRule(new URL('https://allowed.example.com/'), 'GET', rules)).toBeNull();
  });

  it('matches URL wildcard patterns with method filtering', () => {
    expect(
      matchMockRule(new URL('https://api.openai.com/v1/blocked/path?x=1'), 'POST', rules)?.status,
    ).toBe(403);
    expect(
      matchMockRule(new URL('https://api.openai.com/v1/blocked/path'), 'GET', rules),
    ).toBeNull();
  });

  it('serializes JSON, string, and empty bodies with appropriate headers', () => {
    const jsonRes = serializeMockResponse(rules[0]);
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(JSON.parse(jsonRes.body.toString('utf8'))).toEqual({ ok: true });
    expect(jsonRes.headers['content-length']).toBe(String(jsonRes.body.length));

    const emptyRes = serializeMockResponse(rules[1]);
    expect(emptyRes.body.length).toBe(0);
    expect(emptyRes.headers['content-length']).toBe('0');

    const textRes = serializeMockResponse(rules[4]);
    expect(textRes.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(textRes.body.toString('utf8')).toBe('hello');
  });

  it('decides CONNECT action properly for non-LLM HTTPS hosts', () => {
    // Host-only with body -> auto-MITM so client gets full response body
    expect(evaluateConnectRules('telemetry.example.com', rules)).toEqual({ action: 'mitm' });
    // Host-only without body -> reject directly at CONNECT
    expect(evaluateConnectRules('track.ads.example.com', rules)).toMatchObject({
      action: 'reject',
      rule: { status: 403 },
    });
    // Path-scoped rule -> MITM so forward.ts can inspect path
    expect(evaluateConnectRules('api.openai.com', rules)).toEqual({ action: 'mitm' });
    // Explicit mitm: false -> reject at CONNECT even when body exists
    expect(evaluateConnectRules('forced-reject.example.com', rules)).toMatchObject({
      action: 'reject',
      rule: { status: 403 },
    });
    // Unmatched host
    expect(evaluateConnectRules('github.com', rules)).toEqual({ action: 'none' });
  });
});
