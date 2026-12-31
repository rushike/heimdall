import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import {
  matchHostPattern,
  type UpstreamAuthMode,
  type UpstreamProxyConfig,
  type UpstreamProxyTarget,
} from '../config.js';
import {
  extractHostFromUrlPattern,
  isUrlPattern,
  matchesMethod,
  matchUrlPattern,
} from './rules.js';

export interface NegotiateSession {
  step(challengeBase64: string): Promise<string>;
}

export type NegotiateSessionFactory = (
  proxyHost: string,
  spn?: string | null,
  tokenCommand?: string | null,
) => Promise<NegotiateSession>;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TOKEN_SCRIPT = path.resolve(__dirname, '..', '..', 'scripts', 'kerberos-token.mjs');

export interface UpstreamTunnelResult {
  socket: net.Socket;
  /** Any bytes received from the upstream proxy immediately after the CONNECT response headers */
  head: Buffer;
}

const MAX_AUTH_ROUNDS = 3;

export function shouldBypassUpstream(
  targetHost: string,
  upstreamProxy: UpstreamProxyConfig | null | undefined,
): boolean {
  if (!upstreamProxy || !upstreamProxy.url) return true;
  if (!upstreamProxy.bypass || upstreamProxy.bypass.length === 0) return false;
  return upstreamProxy.bypass.some((pattern) => matchHostPattern(targetHost, pattern));
}

function materializeProxyTarget(
  target: UpstreamProxyTarget,
  defaultProxy: UpstreamProxyConfig,
): UpstreamProxyConfig | null {
  if (typeof target === 'string') {
    const normalized = target.trim();
    const lower = normalized.toLowerCase();
    if (!normalized || lower === 'direct') return null;
    if (lower === 'default') {
      return defaultProxy.url ? defaultProxy : null;
    }
    return { url: normalized, auth: 'none' };
  }
  return target.url ? target : null;
}

/**
 * Resolves the effective upstream proxy for a target URL & optional HTTP method.
 * Evaluation order (first match wins):
 *   1. `upstreamProxy.routes` (exact URL/prefix/glob, host, wildcard, optional method)
 *   2. `upstreamProxy.bypass` (hostname match -> null/direct)
 *   3. Default `upstreamProxy.url` (if set)
 *   4. null (direct)
 */
export function resolveUpstreamProxy(
  targetUrl: URL,
  method: string | undefined,
  upstreamProxy: UpstreamProxyConfig | null | undefined,
): UpstreamProxyConfig | null {
  if (!upstreamProxy) return null;

  const fullUrl = targetUrl.toString();
  const hostname = targetUrl.hostname;
  const routes = upstreamProxy.routes;

  if (routes && routes.length > 0) {
    for (const rule of routes) {
      if (rule.enabled === false) continue;
      if (rule.method && (!method || !matchesMethod(rule, method))) continue;

      const pattern = rule.match.trim();
      if (!pattern) continue;

      const matched = isUrlPattern(pattern)
        ? matchUrlPattern(fullUrl, pattern)
        : matchHostPattern(hostname, pattern);

      if (matched) {
        return materializeProxyTarget(rule.proxy, upstreamProxy);
      }
    }
  }

  if (!upstreamProxy.url) return null;
  if (shouldBypassUpstream(hostname, upstreamProxy)) return null;
  return upstreamProxy;
}

/**
 * Returns true if `connect.ts` should MITM a non-LLM HTTPS host so `forward.ts`
 * can inspect the exact URL path or HTTP method for `upstreamProxy.routes`.
 */
export function shouldMitmForUpstreamRoute(
  hostname: string,
  upstreamProxy: UpstreamProxyConfig | null | undefined,
): boolean {
  const routes = upstreamProxy?.routes;
  if (!routes || routes.length === 0) return false;

  for (const rule of routes) {
    if (rule.enabled === false) continue;
    const pattern = rule.match.trim();
    if (!pattern) continue;

    if (isUrlPattern(pattern)) {
      const ruleHost = extractHostFromUrlPattern(pattern);
      if (ruleHost && (ruleHost === '*' || matchHostPattern(hostname, ruleHost))) {
        return rule.mitm !== false;
      }
      continue;
    }

    if (matchHostPattern(hostname, pattern)) {
      if (rule.mitm === true) return true;
      if (rule.mitm === false) return false;
      if (rule.method) return true;
    }
  }

  return false;
}

export function resolveAuthMode(upstreamProxy: UpstreamProxyConfig): UpstreamAuthMode {
  if (upstreamProxy.auth) return upstreamProxy.auth;
  if (upstreamProxy.username) return 'auto';
  return 'none';
}

export function buildBasicAuthHeader(upstreamProxy: UpstreamProxyConfig): string | null {
  if (upstreamProxy.username === undefined || upstreamProxy.username === null) {
    return null;
  }
  const pass = upstreamProxy.password ?? '';
  const encoded = Buffer.from(`${upstreamProxy.username}:${pass}`, 'utf8').toString('base64');
  return `Basic ${encoded}`;
}

export function parseProxyUrl(upstreamProxy: UpstreamProxyConfig): URL {
  if (!upstreamProxy.url) {
    throw new Error('Upstream proxy URL is not configured');
  }
  const parsed = new URL(upstreamProxy.url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported upstream proxy protocol: ${parsed.protocol}`);
  }
  return parsed;
}

export function parseAuthenticateHeader(
  headerValue: string | string[] | undefined,
): { negotiateToken: string | null; hasNegotiate: boolean; hasBasic: boolean } {
  if (!headerValue) {
    return { negotiateToken: null, hasNegotiate: false, hasBasic: false };
  }
  const values = Array.isArray(headerValue) ? headerValue : [headerValue];
  let hasNegotiate = false;
  let hasBasic = false;
  let negotiateToken: string | null = null;

  for (const raw of values) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      const lower = trimmed.toLowerCase();
      if (lower === 'negotiate') {
        hasNegotiate = true;
      } else if (lower.startsWith('negotiate ')) {
        hasNegotiate = true;
        negotiateToken = trimmed.slice('negotiate '.length).trim() || null;
      } else if (lower === 'basic' || lower.startsWith('basic ')) {
        hasBasic = true;
      }
    }
  }

  return { negotiateToken, hasNegotiate, hasBasic };
}

interface RawHttpHeaderResponse {
  statusCode: number;
  headers: Record<string, string[]>;
  rest: Buffer;
}

function parseRawHttpHeaderBlock(buf: Buffer): RawHttpHeaderResponse | null {
  const sepIdx = buf.indexOf('\r\n\r\n');
  if (sepIdx === -1) return null;

  const headerText = buf.subarray(0, sepIdx).toString('latin1');
  const rest = buf.subarray(sepIdx + 4);
  const lines = headerText.split('\r\n');
  const statusLine = lines[0] ?? '';
  const match = statusLine.match(/^HTTP\/\d+\.\d+\s+(\d{3})/i);
  const statusCode = match ? Number(match[1]) : 502;

  const headers: Record<string, string[]> = {};
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (!headers[name]) headers[name] = [];
    headers[name].push(val);
  }

  return { statusCode, headers, rest };
}

function readHttpHeaderResponse(socket: net.Socket, initial: Buffer = Buffer.alloc(0)): Promise<RawHttpHeaderResponse> {
  return new Promise((resolve, reject) => {
    let buffered = initial;

    const already = parseRawHttpHeaderBlock(buffered);
    if (already) {
      resolve(already);
      return;
    }

    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('end', onEnd);
      socket.off('close', onClose);
    };

    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const parsed = parseRawHttpHeaderBlock(buffered);
      if (parsed) {
        cleanup();
        resolve(parsed);
      } else if (buffered.length > 64 * 1024) {
        cleanup();
        reject(new Error('Upstream proxy response headers exceeded 64 KB'));
      }
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const onEnd = () => {
      cleanup();
      reject(new Error('Upstream proxy closed connection before sending headers'));
    };

    const onClose = () => {
      cleanup();
      reject(new Error('Upstream proxy socket closed unexpectedly'));
    };

    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('end', onEnd);
    socket.once('close', onClose);
  });
}

function drainFixedBody(socket: net.Socket, initial: Buffer, contentLength: number): Promise<Buffer> {
  if (contentLength <= 0 || initial.length >= contentLength) {
    return Promise.resolve(initial.subarray(contentLength));
  }
  return new Promise((resolve, reject) => {
    let remaining = contentLength - initial.length;

    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('end', onEnd);
    };

    const onData = (chunk: Buffer) => {
      if (chunk.length >= remaining) {
        const leftover = chunk.subarray(remaining);
        cleanup();
        resolve(leftover);
      } else {
        remaining -= chunk.length;
      }
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const onEnd = () => {
      cleanup();
      resolve(Buffer.alloc(0));
    };

    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('end', onEnd);
  });
}

export function loadExtraCaOption(caFile?: string | null): string[] | undefined {
  if (!caFile || !caFile.trim()) return undefined;
  const resolved = path.resolve(caFile.trim());
  if (!fs.existsSync(resolved)) {
    throw new Error(`Upstream CA file not found: ${resolved}`);
  }
  const extraPem = fs.readFileSync(resolved, 'utf8');
  return [...tls.rootCertificates, extraPem];
}

function runTokenCommand(
  command: string,
  args: string[],
  options: { useShell?: boolean } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const onDone = (err: Error | null, stdout: string, stderr: string) => {
      if (err) {
        const msg = (stderr || '').trim() || err.message;
        reject(new Error(`Kerberos token wrapper failed: ${msg}`));
        return;
      }
      const token = (stdout || '').trim();
      if (!token) {
        reject(new Error('Kerberos token wrapper returned an empty token'));
        return;
      }
      resolve(token);
    };

    if (options.useShell) {
      if (process.platform === 'win32') {
        execFile(command, args, { timeout: 15000, encoding: 'utf8', shell: true }, onDone);
      } else {
        execFile('/bin/sh', ['-c', `${command} "$1" "$2"`, '_', args[0] ?? '', args[1] ?? ''], {
          timeout: 15000,
          encoding: 'utf8',
        }, onDone);
      }
      return;
    }

    execFile(command, args, { timeout: 15000, encoding: 'utf8' }, onDone);
  });
}

export const defaultNegotiateFactory: NegotiateSessionFactory = async (
  proxyHost,
  spn,
  tokenCommand,
) => {
  const service = spn || `HTTP@${proxyHost}`;
  return {
    step: (challengeBase64: string) => {
      if (tokenCommand && tokenCommand.trim()) {
        const cmd = tokenCommand.trim();
        return runTokenCommand(cmd, [service, challengeBase64], { useShell: /\s/.test(cmd) });
      }
      return runTokenCommand(process.execPath, [DEFAULT_TOKEN_SCRIPT, service, challengeBase64]);
    },
  };
};

function connectProxySocket(proxyUrl: URL, caFile?: string | null): Promise<net.Socket> {
  const port = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80);
  return new Promise((resolve, reject) => {
    let ca: string[] | undefined;
    if (proxyUrl.protocol === 'https:' && caFile) {
      try {
        ca = loadExtraCaOption(caFile);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
    }
    const socket =
      proxyUrl.protocol === 'https:'
        ? tls.connect({ host: proxyUrl.hostname, port, servername: proxyUrl.hostname, ...(ca ? { ca } : {}) })
        : net.connect({ host: proxyUrl.hostname, port });

    const onConnect = () => {
      socket.off('error', onError);
      resolve(socket);
    };
    const onError = (err: Error) => {
      socket.off(proxyUrl.protocol === 'https:' ? 'secureConnect' : 'connect', onConnect);
      reject(err);
    };

    socket.once(proxyUrl.protocol === 'https:' ? 'secureConnect' : 'connect', onConnect);
    socket.once('error', onError);
  });
}

/**
 * Opens a TCP tunnel to `targetHost:targetPort` — either directly (when bypassed)
 * or via HTTP CONNECT through the configured upstream proxy (supporting
 * `none`, `basic`, `negotiate` / Kerberos SPNEGO, and `auto`).
 */
export async function openUpstreamTunnel(
  targetHost: string,
  targetPort: number,
  upstreamProxy: UpstreamProxyConfig | null | undefined,
  negotiateFactory: NegotiateSessionFactory = defaultNegotiateFactory,
): Promise<UpstreamTunnelResult> {
  if (!upstreamProxy || shouldBypassUpstream(targetHost, upstreamProxy)) {
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.connect(targetPort, targetHost);
      const onConnect = () => {
        s.off('error', onError);
        resolve(s);
      };
      const onError = (err: Error) => {
        s.off('connect', onConnect);
        reject(err);
      };
      s.once('connect', onConnect);
      s.once('error', onError);
    });
    return { socket, head: Buffer.alloc(0) };
  }

  const proxyUrl = parseProxyUrl(upstreamProxy);
  const authMode = resolveAuthMode(upstreamProxy);
  const hostHeader = targetHost.includes(':') ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;

  let socket: net.Socket | null = null;
  let pendingBytes: Buffer = Buffer.alloc(0);
  let negotiateSession: NegotiateSession | null = null;
  let authHeader: string | null = null;

  // Pre-auth when explicitly configured
  if (authMode === 'basic') {
    authHeader = buildBasicAuthHeader(upstreamProxy);
  } else if (authMode === 'negotiate') {
    negotiateSession = await negotiateFactory(proxyUrl.hostname, upstreamProxy.spn, upstreamProxy.tokenCommand);
    const token = await negotiateSession.step('');
    authHeader = token ? `Negotiate ${token}` : null;
  }

  try {
    for (let round = 0; round < MAX_AUTH_ROUNDS; round++) {
      if (!socket || socket.destroyed) {
        socket = await connectProxySocket(proxyUrl, upstreamProxy.caFile);
        pendingBytes = Buffer.alloc(0);
      }

      const lines = [
        `CONNECT ${hostHeader} HTTP/1.1`,
        `Host: ${hostHeader}`,
        `Proxy-Connection: keep-alive`,
      ];
      if (authHeader) {
        lines.push(`Proxy-Authorization: ${authHeader}`);
      }
      lines.push('', '');

      socket.write(lines.join('\r\n'));

      const response = await readHttpHeaderResponse(socket, pendingBytes);
      pendingBytes = Buffer.alloc(0);

      if (response.statusCode === 200) {
        return { socket, head: response.rest };
      }

      if (response.statusCode !== 407) {
        socket.destroy();
        throw new Error(`Upstream proxy CONNECT failed: HTTP ${response.statusCode}`);
      }

      const authInfo = parseAuthenticateHeader(response.headers['proxy-authenticate']);
      const canReuseSocket =
        !(response.headers['connection'] ?? []).some((v) => v.toLowerCase().includes('close')) &&
        !(response.headers['proxy-connection'] ?? []).some((v) => v.toLowerCase().includes('close'));

      const contentLengthHeader = response.headers['content-length']?.[0];
      const contentLength = contentLengthHeader ? Number(contentLengthHeader) : 0;
      if (canReuseSocket && Number.isFinite(contentLength) && contentLength >= 0) {
        pendingBytes = await drainFixedBody(socket, response.rest, contentLength);
      } else {
        socket.destroy();
        socket = null;
        pendingBytes = Buffer.alloc(0);
      }

      if (authInfo.hasNegotiate && (authMode === 'negotiate' || authMode === 'auto')) {
        if (!negotiateSession) {
          negotiateSession = await negotiateFactory(proxyUrl.hostname, upstreamProxy.spn, upstreamProxy.tokenCommand);
        }
        const nextToken = await negotiateSession.step(authInfo.negotiateToken ?? '');
        if (!nextToken) {
          throw new Error('Upstream proxy Negotiate auth produced an empty token');
        }
        authHeader = `Negotiate ${nextToken}`;
        continue;
      }

      if (authInfo.hasBasic && (authMode === 'basic' || authMode === 'auto')) {
        const basic = buildBasicAuthHeader(upstreamProxy);
        if (!basic) {
          throw new Error('Upstream proxy requested Basic auth, but no username is configured');
        }
        authHeader = basic;
        continue;
      }

      throw new Error(
        `Upstream proxy authentication required (HTTP 407) with unsupported scheme or auth mode "${authMode}"`,
      );
    }

    throw new Error(`Upstream proxy authentication failed after ${MAX_AUTH_ROUNDS} attempts`);
  } catch (err) {
    if (socket && !socket.destroyed) socket.destroy();
    throw err;
  }
}

/**
 * Computes the initial Proxy-Authorization header for plain HTTP forward requests.
 */
export async function getInitialProxyAuthHeader(
  upstreamProxy: UpstreamProxyConfig,
  negotiateFactory: NegotiateSessionFactory = defaultNegotiateFactory,
): Promise<{ header: string | null; session: NegotiateSession | null }> {
  const authMode = resolveAuthMode(upstreamProxy);
  if (authMode === 'basic') {
    return { header: buildBasicAuthHeader(upstreamProxy), session: null };
  }
  if (authMode === 'negotiate') {
    const proxyUrl = parseProxyUrl(upstreamProxy);
    const session = await negotiateFactory(proxyUrl.hostname, upstreamProxy.spn, upstreamProxy.tokenCommand);
    const token = await session.step('');
    return { header: token ? `Negotiate ${token}` : null, session };
  }
  return { header: null, session: null };
}

/**
 * Creates an `https.Agent` that establishes TLS over an upstream proxy CONNECT tunnel.
 */
export function createUpstreamHttpsAgent(
  upstreamProxy: UpstreamProxyConfig,
  negotiateFactory: NegotiateSessionFactory = defaultNegotiateFactory,
): https.Agent {
  const agent = new https.Agent({ keepAlive: false });
  const originalCreateConnection = agent.createConnection.bind(agent);

  // Override createConnection to tunnel via HTTP CONNECT first, then upgrade to TLS
  (agent as unknown as {
    createConnection: (
      options: https.RequestOptions & { hostname?: string; host?: string; port?: number | string; servername?: string },
      callback?: (err: Error | null, socket: tls.TLSSocket | net.Socket) => void,
    ) => tls.TLSSocket | undefined;
  }).createConnection = (options, callback) => {
    const targetHost = options.hostname || options.host || '';
    const targetPort = Number(options.port) || 443;
    const servername = options.servername || targetHost;

    if (!targetHost || shouldBypassUpstream(targetHost, upstreamProxy)) {
      return originalCreateConnection(
        options,
        callback as ((err: Error | null, stream: import('node:stream').Duplex) => void) | undefined,
      ) as tls.TLSSocket;
    }

    openUpstreamTunnel(targetHost, targetPort, upstreamProxy, negotiateFactory)
      .then(({ socket, head }) => {
        if (head.length > 0) {
          socket.unshift(head);
        }
        const ca = loadExtraCaOption(upstreamProxy.caFile);
        const tlsSocket = tls.connect({
          socket,
          servername,
          rejectUnauthorized: options.rejectUnauthorized,
          ...(ca ? { ca } : {}),
        });
        if (callback) {
          callback(null, tlsSocket);
        }
      })
      .catch((err) => {
        if (callback) {
          callback(err instanceof Error ? err : new Error(String(err)), undefined as unknown as net.Socket);
        }
      });

    return undefined;
  };

  return agent;
}
