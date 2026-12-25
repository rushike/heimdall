import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyConfigAssignments, type UpstreamProxyConfig } from '../src/config.js';
import {
  resolveUpstreamProxy,
  shouldMitmForUpstreamRoute,
} from '../src/proxy/upstream.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('upstreamProxy.routes', () => {
  const baseUpstream: UpstreamProxyConfig = {
    url: 'http://default-proxy.corp.local:8080',
    auth: 'negotiate',
    bypass: ['localhost', '127.0.0.1', '*.corp'],
    routes: [
      {
        match: 'https://internal.corp/ai/*',
        proxy: 'default',
      },
      {
        match: 'api.openai.com',
        proxy: 'http://llm-proxy.corp.local:8080',
      },
      {
        match: 'https://telemetry.example.com/events*',
        method: 'POST',
        proxy: 'direct',
      },
      {
        match: '*.eu.example.com',
        proxy: {
          url: 'http://eu-proxy.corp.local:8080',
          auth: 'basic',
          username: 'alice',
          password: 'secret',
        },
      },
      {
        match: 'disabled.example.com',
        proxy: 'http://never-used:9999',
        enabled: false,
      },
    ],
  };

  it('routes exact host match to string shorthand proxy (auth: none)', () => {
    const resolved = resolveUpstreamProxy(
      new URL('https://api.openai.com/v1/chat/completions'),
      'POST',
      baseUpstream,
    );
    expect(resolved).toEqual({
      url: 'http://llm-proxy.corp.local:8080',
      auth: 'none',
    });
  });

  it('routes wildcard host match to inline proxy object with credentials', () => {
    const resolved = resolveUpstreamProxy(
      new URL('https://api.eu.example.com/v1/test'),
      'GET',
      baseUpstream,
    );
    expect(resolved).toEqual({
      url: 'http://eu-proxy.corp.local:8080',
      auth: 'basic',
      username: 'alice',
      password: 'secret',
    });
  });

  it('routes exact URL + method rule to direct and respects method mismatch', () => {
    expect(
      resolveUpstreamProxy(
        new URL('https://telemetry.example.com/events/batch'),
        'POST',
        baseUpstream,
      ),
    ).toBeNull();

    // GET does not match POST-only route -> falls through to default proxy
    expect(
      resolveUpstreamProxy(
        new URL('https://telemetry.example.com/events/batch'),
        'GET',
        baseUpstream,
      )?.url,
    ).toBe('http://default-proxy.corp.local:8080');
  });

  it('allows proxy: "default" route to override bypass', () => {
    expect(
      resolveUpstreamProxy(
        new URL('https://internal.corp/ai/completions'),
        'POST',
        baseUpstream,
      )?.url,
    ).toBe('http://default-proxy.corp.local:8080');

    expect(
      resolveUpstreamProxy(
        new URL('https://internal.corp/other'),
        'GET',
        baseUpstream,
      ),
    ).toBeNull();
  });

  it('skips disabled routes and falls back to default proxy', () => {
    const resolved = resolveUpstreamProxy(
      new URL('https://disabled.example.com/'),
      'GET',
      baseUpstream,
    );
    expect(resolved?.url).toBe('http://default-proxy.corp.local:8080');
  });

  it('supports routes without a default upstreamProxy.url', () => {
    const routesOnly: UpstreamProxyConfig = {
      routes: [
        { match: 'api.openai.com', proxy: 'http://special:8080' },
      ],
    };
    expect(
      resolveUpstreamProxy(new URL('https://api.openai.com/v1/models'), 'GET', routesOnly),
    ).toEqual({ url: 'http://special:8080', auth: 'none' });
    expect(
      resolveUpstreamProxy(new URL('https://example.com/'), 'GET', routesOnly),
    ).toBeNull();
  });

  it('triggers MITM only for URL/method rules (or explicit mitm: true)', () => {
    expect(shouldMitmForUpstreamRoute('internal.corp', baseUpstream)).toBe(true);
    expect(shouldMitmForUpstreamRoute('telemetry.example.com', baseUpstream)).toBe(true);
    expect(shouldMitmForUpstreamRoute('api.eu.example.com', baseUpstream)).toBe(false);
    expect(shouldMitmForUpstreamRoute('example.com', baseUpstream)).toBe(false);

    const optOut: UpstreamProxyConfig = {
      routes: [
        { match: 'https://no-mitm.example.com/path*', proxy: 'direct', mitm: false },
      ],
    };
    expect(shouldMitmForUpstreamRoute('no-mitm.example.com', optOut)).toBe(false);
  });

  it('validates upstreamProxy.routes in applyConfigAssignments', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-routes-'));
    tempDirs.push(dir);
    const configPath = path.join(dir, 'config.json');

    const routesJson = JSON.stringify([
      { match: 'api.openai.com', proxy: 'http://special:8080' },
      { match: 'https://internal.corp/ai/*', proxy: 'default' },
    ]);

    const res = applyConfigAssignments(configPath, [
      `upstreamProxy.routes=${routesJson}`,
    ]);
    expect(res.updatedKeys).toEqual(['upstreamProxy.routes']);
    expect((res.config.upstreamProxy as UpstreamProxyConfig).routes).toHaveLength(2);

    expect(() =>
      applyConfigAssignments(configPath, [
        'upstreamProxy.routes=[{"match":"a.com","proxy":""}]',
      ]),
    ).toThrow(/non-empty/);
  });
});
