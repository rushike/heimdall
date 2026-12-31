import http from 'node:http';
import https from 'node:https';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';
import type { ProxyConfig, UpstreamProxyConfig } from '../config.js';
import { matchMockRule, serializeMockResponse } from './rules.js';
import {
  buildBasicAuthHeader,
  createUpstreamHttpsAgent,
  defaultNegotiateFactory,
  getInitialProxyAuthHeader,
  loadExtraCaOption,
  parseAuthenticateHeader,
  parseProxyUrl,
  resolveAuthMode,
  resolveUpstreamProxy,
  type NegotiateSession,
} from './upstream.js';

export type RoutingMode = 'reverse' | 'mitm' | 'forward';

export interface RawExchange {
  routingMode: RoutingMode;
  method: string;
  url: string;
  host: string;
  sanitizedPath: string;
  requestHeaders: http.IncomingHttpHeaders;
  requestBody: Buffer;
  requestTruncated: boolean;
  requestBytes: number;
  statusCode: number;
  responseHeaders: http.IncomingHttpHeaders;
  responseBody: Buffer;
  responseTruncated: boolean;
  responseBytes: number;
  startTime: number;
  firstByteTime: number | null;
  endTime: number;
  errorMessage: string | null;
}

export interface ForwardContext {
  routingMode: RoutingMode;
  mitmHost?: string;
  mitmPort?: number;
  config: ProxyConfig;
  onExchange?: (exchange: RawExchange) => void;
}

const REVERSE_ROUTES: Array<{ prefix: string; origin: string; stripPrefix: boolean; basePath?: string }> = [
  { prefix: '/openai/', origin: 'https://api.openai.com', stripPrefix: true },
  { prefix: '/anthropic/', origin: 'https://api.anthropic.com', stripPrefix: true },
  { prefix: '/gemini/', origin: 'https://generativelanguage.googleapis.com', stripPrefix: true },
  { prefix: '/openrouter/', origin: 'https://openrouter.ai', stripPrefix: true, basePath: '/api' },
  { prefix: '/copilot/', origin: 'https://api.githubcopilot.com', stripPrefix: true },
];

const SENSITIVE_QUERY_KEYS = new Set(['key', 'api_key', 'apikey', 'token', 'access_token', 'secret']);

export function sanitizeUrlPath(urlObj: URL): string {
  const cloned = new URL(urlObj.toString());
  for (const paramKey of Array.from(cloned.searchParams.keys())) {
    if (SENSITIVE_QUERY_KEYS.has(paramKey.toLowerCase())) {
      cloned.searchParams.set(paramKey, 'REDACTED');
    }
  }
  return cloned.pathname + (cloned.search || '');
}

export function resolveUpstreamUrl(
  reqUrl: string,
  reqHeaders: http.IncomingHttpHeaders,
  ctx: Pick<ForwardContext, 'routingMode' | 'mitmHost' | 'mitmPort'>,
): URL | null {
  if (ctx.routingMode === 'mitm' && ctx.mitmHost) {
    const portSuffix = ctx.mitmPort && ctx.mitmPort !== 443 ? `:${ctx.mitmPort}` : '';
    const rel = reqUrl.startsWith('/') ? reqUrl : `/${reqUrl}`;
    return new URL(`https://${ctx.mitmHost}${portSuffix}${rel}`);
  }

  if (reqUrl.startsWith('http://') || reqUrl.startsWith('https://')) {
    return new URL(reqUrl);
  }

  // Reverse proxy routes
  for (const route of REVERSE_ROUTES) {
    if (reqUrl.startsWith(route.prefix) || reqUrl === route.prefix.slice(0, -1)) {
      const rest = reqUrl.slice(route.prefix.length - 1); // keeps leading '/'
      const base = route.basePath ? `${route.basePath}${rest}` : rest;
      return new URL(`${route.origin}${base}`);
    }
  }

  // Generic /proxy/<scheme>/<host>/...
  const genericMatch = reqUrl.match(/^\/proxy\/(https?)\/([^/]+)(\/.*)?$/);
  if (genericMatch) {
    const [, scheme, host, rest = '/'] = genericMatch;
    return new URL(`${scheme}://${host}${rest}`);
  }

  // Fallback if Host header points elsewhere (non-local)
  const hostHeader = reqHeaders.host;
  if (hostHeader && !hostHeader.startsWith('127.0.0.1') && !hostHeader.startsWith('localhost')) {
    return new URL(`https://${hostHeader}${reqUrl.startsWith('/') ? reqUrl : `/${reqUrl}`}`);
  }

  return null;
}

function buildUpstreamHeaders(
  reqHeaders: http.IncomingHttpHeaders,
  targetUrl: URL,
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  const hopByHop = new Set([
    'proxy-connection',
    'proxy-authorization',
    'connection',
    'keep-alive',
    'upgrade',
  ]);

  for (const [key, value] of Object.entries(reqHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (hopByHop.has(lower)) continue;
    if (lower === 'host') continue;
    out[key] = value;
  }

  // Rewrite Host to match upstream target (critical for reverse-proxy & Cloudflare/API gateways)
  out.host = targetUrl.host;
  return out;
}

function createDecompressStream(contentEncoding: string | string[] | undefined): NodeJS.ReadWriteStream | null {
  const raw = Array.isArray(contentEncoding) ? contentEncoding[0] : contentEncoding;
  if (!raw) return null;
  const enc = raw.toLowerCase().trim();
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.createGunzip();
  if (enc === 'deflate') return zlib.createInflate();
  if (enc === 'br') return zlib.createBrotliDecompress();
  if (enc === 'zstd' && typeof (zlib as unknown as { createZstdDecompress?: () => NodeJS.ReadWriteStream }).createZstdDecompress === 'function') {
    return (zlib as unknown as { createZstdDecompress: () => NodeJS.ReadWriteStream }).createZstdDecompress();
  }
  return null;
}

function maybeDecompressBuffer(buf: Buffer, contentEncoding: string | string[] | undefined): Buffer {
  if (buf.length === 0) return buf;
  const raw = Array.isArray(contentEncoding) ? contentEncoding[0] : contentEncoding;
  if (!raw) return buf;
  const enc = raw.toLowerCase().trim();
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf);
    if (enc === 'deflate') return zlib.inflateSync(buf);
    if (enc === 'br') return zlib.brotliDecompressSync(buf);
    if (enc === 'zstd' && typeof (zlib as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer }).zstdDecompressSync === 'function') {
      return (zlib as unknown as { zstdDecompressSync: (b: Buffer) => Buffer }).zstdDecompressSync(buf);
    }
  } catch {
    return buf;
  }
  return buf;
}

const cachedAgents = new Map<string, https.Agent>();

export function clearCachedUpstreamAgents(): void {
  for (const agent of cachedAgents.values()) {
    agent.destroy();
  }
  cachedAgents.clear();
}

function getProxyAgentKey(proxy: UpstreamProxyConfig): string {
  return JSON.stringify([
    proxy.url ?? '',
    proxy.auth ?? '',
    proxy.username ?? '',
    proxy.password ?? '',
    proxy.spn ?? '',
    proxy.tokenCommand ?? '',
    proxy.caFile ?? '',
  ]);
}

function getHttpsAgent(resolvedProxy: UpstreamProxyConfig | null): https.Agent | undefined {
  if (!resolvedProxy || !resolvedProxy.url) {
    return undefined;
  }
  const key = getProxyAgentKey(resolvedProxy);
  let agent = cachedAgents.get(key);
  if (!agent) {
    // Bypass was already evaluated by resolveUpstreamProxy(); strip it here so
    // an explicit `proxy: "default"` route can override `upstreamProxy.bypass`.
    agent = createUpstreamHttpsAgent({ ...resolvedProxy, bypass: undefined });
    cachedAgents.set(key, agent);
  }
  return agent;
}

export function handleHttpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: ForwardContext,
): void {
  const startTime = Date.now();
  const reqUrl = req.url || '/';
  const targetUrl = resolveUpstreamUrl(reqUrl, req.headers, ctx);

  if (!targetUrl) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        error: 'Unknown reverse-proxy route',
        hint: 'Use /openai/..., /anthropic/..., /gemini/..., /openrouter/..., /copilot/..., or /proxy/<scheme>/<host>/...',
      }),
    );
    return;
  }

  // Check site/URL restriction & mock response map before sending anything out
  const matchedRule = matchMockRule(targetUrl, req.method || 'GET', ctx.config.rules);
  if (matchedRule) {
    const mock = serializeMockResponse(matchedRule);
    if (ctx.config.verbose || mock.status >= 400) {
      console.log(
        `[MOCK]   ${mock.status} ${req.method || 'GET'} ${targetUrl.toString()} (rule="${matchedRule.match}")`,
      );
    }
    req.resume();
    res.writeHead(mock.status, mock.headers);
    res.end(mock.body);
    return;
  }

  const maxInspect = ctx.config.maxInspectBytes;
  const reqChunks: Buffer[] = [];
  let reqCollected = 0;
  let reqBytes = 0;
  let reqTruncated = false;

  const isHttps = targetUrl.protocol === 'https:';
  const resolvedUpstream = resolveUpstreamProxy(
    targetUrl,
    req.method || 'GET',
    ctx.config.upstreamProxy,
  );
  if (ctx.config.verbose) {
    console.log(
      `[ROUTE]  ${req.method || 'GET'} ${targetUrl.toString()} -> ${resolvedUpstream?.url ?? 'DIRECT'}`,
    );
  }
  const useUpstreamForHttp = !isHttps && Boolean(resolvedUpstream?.url);
  const upstreamHeaders = buildUpstreamHeaders(req.headers, targetUrl);

  const attachUpstreamResponse = (upstreamRes: http.IncomingMessage) => {
      let firstByteTime: number | null = null;
      let resBytes = 0;

      // Forward status & headers immediately
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);

      // Set up non-blocking tap (never .pipe(tap) so tap backpressure cannot stall res)
      let tapStream: PassThrough | null = new PassThrough();
      let tapFailed = false;
      const resChunks: Buffer[] = [];
      let resCollected = 0;
      let resTruncated = false;

      const finishTap = (errorMessage: string | null) => {
        if (!ctx.onExchange) return;
        try {
          ctx.onExchange({
            routingMode: ctx.routingMode,
            method: req.method || 'GET',
            url: targetUrl.toString(),
            host: targetUrl.hostname,
            sanitizedPath: sanitizeUrlPath(targetUrl),
            requestHeaders: req.headers,
            requestBody: maybeDecompressBuffer(Buffer.concat(reqChunks), req.headers['content-encoding']),
            requestTruncated: reqTruncated,
            requestBytes: reqBytes,
            statusCode: upstreamRes.statusCode || 502,
            responseHeaders: upstreamRes.headers,
            responseBody: Buffer.concat(resChunks),
            responseTruncated: resTruncated,
            responseBytes: resBytes,
            startTime,
            firstByteTime,
            endTime: Date.now(),
            errorMessage,
          });
        } catch {
          // Fail-open: never allow tracker/parser/DB errors to surface
        }
      };

      try {
        const decompressor = createDecompressStream(upstreamRes.headers['content-encoding']);
        const tapOutput: NodeJS.ReadableStream = decompressor ? tapStream.pipe(decompressor) : tapStream;

        if (decompressor) {
          decompressor.on('error', () => {
            tapFailed = true;
            tapStream = null;
          });
        }

        tapStream.on('error', () => {
          tapFailed = true;
          tapStream = null;
        });

        tapOutput.on('data', (chunk: Buffer) => {
          if (resCollected < maxInspect) {
            const remaining = maxInspect - resCollected;
            const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
            resChunks.push(slice);
            resCollected += slice.length;
            if (chunk.length > remaining) {
              resTruncated = true;
            }
          } else {
            resTruncated = true;
          }
        });

        tapOutput.on('end', () => {
          finishTap(null);
        });

        tapOutput.on('error', () => {
          finishTap(null);
        });
      } catch {
        tapFailed = true;
        tapStream = null;
      }

      upstreamRes.on('data', (chunk: Buffer) => {
        if (firstByteTime === null) {
          firstByteTime = Date.now();
        }
        resBytes += chunk.length;

        if (tapStream && !tapFailed) {
          try {
            tapStream.write(chunk);
          } catch {
            tapFailed = true;
            tapStream = null;
          }
        }
      });

      upstreamRes.on('end', () => {
        if (tapStream && !tapFailed) {
          try {
            tapStream.end();
          } catch {
            finishTap(null);
          }
        } else {
          finishTap(null);
        }
      });

      upstreamRes.on('error', (err) => {
        if (tapStream && !tapFailed) {
          try {
            tapStream.destroy();
          } catch {
            // ignore
          }
        }
        finishTap(err.message);
        if (!res.writableEnded) {
          res.destroy(err);
        }
      });

      upstreamRes.pipe(res);
  };

  const handleUpstreamError = (err: Error) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Upstream connection failed', detail: err.message }));
    } else if (!res.writableEnded) {
      res.destroy(err);
    }

    if (ctx.onExchange) {
      try {
        ctx.onExchange({
          routingMode: ctx.routingMode,
          method: req.method || 'GET',
          url: targetUrl.toString(),
          host: targetUrl.hostname,
          sanitizedPath: sanitizeUrlPath(targetUrl),
          requestHeaders: req.headers,
          requestBody: Buffer.concat(reqChunks),
          requestTruncated: reqTruncated,
          requestBytes: reqBytes,
          statusCode: 502,
          responseHeaders: {},
          responseBody: Buffer.alloc(0),
          responseTruncated: false,
          responseBytes: 0,
          startTime,
          firstByteTime: null,
          endTime: Date.now(),
          errorMessage: err.message,
        });
      } catch {
        // Fail-open
      }
    }
  };

  // Plain HTTP via upstream proxy: buffer full outbound request body separately from
  // inspection cap so 407 auth challenges can be retried without truncating large bodies.
  if (useUpstreamForHttp && resolvedUpstream) {
    const upstreamProxy = resolvedUpstream;
    const outboundChunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      reqBytes += chunk.length;
      outboundChunks.push(chunk);
      if (reqCollected < maxInspect) {
        const remaining = maxInspect - reqCollected;
        const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
        reqChunks.push(slice);
        reqCollected += slice.length;
        if (chunk.length > remaining) reqTruncated = true;
      } else {
        reqTruncated = true;
      }
    });

    req.on('end', () => {
      const proxyUrl = parseProxyUrl(upstreamProxy);
      const authMode = resolveAuthMode(upstreamProxy);
      const proxyTransport = proxyUrl.protocol === 'https:' ? https : http;
      const bodyBuf = Buffer.concat(outboundChunks);
      let proxyCa: string[] | undefined;
      if (proxyUrl.protocol === 'https:' && upstreamProxy.caFile) {
        try {
          proxyCa = loadExtraCaOption(upstreamProxy.caFile);
        } catch (err) {
          handleUpstreamError(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      }

      const sendWithAuth = (
        proxyAuthHeader: string | null,
        session: NegotiateSession | null,
        attempt: number,
      ) => {
        const headers: http.OutgoingHttpHeaders = { ...upstreamHeaders };
        if (proxyAuthHeader) {
          headers['proxy-authorization'] = proxyAuthHeader;
        }
        const upstreamReq = proxyTransport.request(
          {
            protocol: proxyUrl.protocol,
            hostname: proxyUrl.hostname,
            port: Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80),
            path: targetUrl.toString(),
            method: req.method || 'GET',
            headers,
            ...(proxyCa ? { ca: proxyCa } : {}),
          },
          (upstreamRes) => {
            if (upstreamRes.statusCode === 407 && attempt < 2) {
              const authInfo = parseAuthenticateHeader(upstreamRes.headers['proxy-authenticate']);
              upstreamRes.resume();
              if (authInfo.hasNegotiate && (authMode === 'negotiate' || authMode === 'auto')) {
                const sessionPromise = session
                  ? Promise.resolve(session)
                  : defaultNegotiateFactory(proxyUrl.hostname, upstreamProxy.spn, upstreamProxy.tokenCommand);
                sessionPromise
                  .then((s) => s.step(authInfo.negotiateToken ?? '').then((tok) => ({ s, tok })))
                  .then(({ s, tok }) => sendWithAuth(`Negotiate ${tok}`, s, attempt + 1))
                  .catch((err) => handleUpstreamError(err instanceof Error ? err : new Error(String(err))));
                return;
              }
              if (authInfo.hasBasic && (authMode === 'basic' || authMode === 'auto')) {
                const basic = buildBasicAuthHeader(upstreamProxy);
                if (basic) {
                  sendWithAuth(basic, null, attempt + 1);
                  return;
                }
              }
            }
            attachUpstreamResponse(upstreamRes);
          },
        );
        upstreamReq.on('error', handleUpstreamError);
        res.on('close', () => {
          if (!upstreamReq.destroyed && !res.writableFinished) {
            upstreamReq.destroy();
          }
        });
        if (bodyBuf.length > 0) upstreamReq.write(bodyBuf);
        upstreamReq.end();
      };

      getInitialProxyAuthHeader(upstreamProxy)
        .then(({ header, session }) => sendWithAuth(header, session, 0))
        .catch((err) => handleUpstreamError(err instanceof Error ? err : new Error(String(err))));
    });
    return;
  }

  // Standard direct or HTTPS-over-upstream-CONNECT path
  req.on('data', (chunk: Buffer) => {
    reqBytes += chunk.length;
    if (reqCollected < maxInspect) {
      const remaining = maxInspect - reqCollected;
      const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
      reqChunks.push(slice);
      reqCollected += slice.length;
      if (chunk.length > remaining) {
        reqTruncated = true;
      }
    } else {
      reqTruncated = true;
    }
  });

  const transport = isHttps ? https : http;
  const agent = isHttps ? getHttpsAgent(resolvedUpstream) : undefined;

  const upstreamReq = transport.request(
    {
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port || (isHttps ? 443 : 80),
      path: targetUrl.pathname + targetUrl.search,
      method: req.method || 'GET',
      headers: upstreamHeaders,
      agent,
    },
    attachUpstreamResponse,
  );

  upstreamReq.on('error', handleUpstreamError);

  res.on('close', () => {
    if (!upstreamReq.destroyed && !res.writableFinished) {
      upstreamReq.destroy();
    }
  });

  req.pipe(upstreamReq);
}
