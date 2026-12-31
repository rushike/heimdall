import http from 'node:http';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { isLlmHost, type ProxyConfig } from '../config.js';
import type { CertManager } from '../tls/ca.js';
import { evaluateConnectRules } from './rules.js';
import {
  openUpstreamTunnel,
  resolveUpstreamProxy,
  shouldMitmForUpstreamRoute,
} from './upstream.js';

export function parseConnectTarget(target: string): { host: string; port: number } | null {
  const trimmed = target.trim();
  if (!trimmed) return null;

  // IPv6 literal: [::1]:443
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return null;
    const host = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    const port = rest.startsWith(':') ? Number(rest.slice(1)) : 443;
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host, port };
  }

  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon === -1) {
    return { host: trimmed, port: 443 };
  }
  const host = trimmed.slice(0, lastColon);
  const port = Number(trimmed.slice(lastColon + 1));
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

function isSelfLoop(host: string, port: number, config: ProxyConfig): boolean {
  const h = host.toLowerCase();
  return (
    port === config.proxyPort &&
    (h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === config.host.toLowerCase())
  );
}

export function createConnectHandler(
  config: ProxyConfig,
  certManager: CertManager,
  mitmHttpServer: http.Server,
  activeSockets?: Set<Duplex>,
) {
  return async (req: http.IncomingMessage, clientSocket: Duplex, head: Buffer): Promise<void> => {
    if (activeSockets) {
      activeSockets.add(clientSocket);
      clientSocket.once('close', () => activeSockets.delete(clientSocket));
    }

    // Immediate error handler so client resets never crash the proxy
    clientSocket.on('error', () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });

    const parsed = parseConnectTarget(req.url || '');
    if (!parsed) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }

    const { host, port } = parsed;
    if (isSelfLoop(host, port, config)) {
      clientSocket.end('HTTP/1.1 400 Proxy Loop Detected\r\n\r\n');
      return;
    }

    const ruleDecision = evaluateConnectRules(host, config.rules);
    if (ruleDecision.action === 'reject') {
      const status = ruleDecision.rule.status;
      const reason = http.STATUS_CODES[status] || 'Blocked';
      if (config.verbose || status >= 400) {
        console.log(`[BLOCK]  ${status} ${host}:${port} (rule="${ruleDecision.rule.match}")`);
      }
      clientSocket.end(`HTTP/1.1 ${status} ${reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }

    const shouldMitm =
      ruleDecision.action === 'mitm' ||
      isLlmHost(host, config.llmHosts) ||
      shouldMitmForUpstreamRoute(host, config.upstreamProxy);
    if (!shouldMitm) {
      const targetUrl = new URL(`https://${host.includes(':') ? `[${host}]` : host}:${port}/`);
      const resolvedProxy = resolveUpstreamProxy(targetUrl, undefined, config.upstreamProxy);
      if (config.verbose) {
        console.log(`[TUNNEL] ${host}:${port} -> ${resolvedProxy?.url ?? 'DIRECT'}`);
      }
      // Blind TCP tunnel (direct or via upstream proxy): zero TLS interception, zero inspection
      // Strip `bypass` so an explicit `proxy: "default"` route overrides `upstreamProxy.bypass`.
      const tunnelProxy = resolvedProxy ? { ...resolvedProxy, bypass: undefined } : null;
      try {
        const { socket: upstream, head: upstreamHead } = await openUpstreamTunnel(host, port, tunnelProxy);
        if (clientSocket.destroyed) {
          upstream.destroy();
          return;
        }

        if (activeSockets) {
          activeSockets.add(upstream);
          upstream.once('close', () => activeSockets.delete(upstream));
        }

        let established = false;
        upstream.on('error', () => {
          if (clientSocket.destroyed) return;
          if (!established) {
            clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
          } else {
            clientSocket.destroy();
          }
        });

        clientSocket.on('close', () => {
          if (!upstream.destroyed) upstream.destroy();
        });

        established = true;
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (upstreamHead.length > 0) {
          clientSocket.write(upstreamHead);
        }
        if (head && head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      } catch (err) {
        if (config.verbose) {
          console.error(`[TUNNEL ERR] ${host}:${port} -> ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!clientSocket.destroyed) {
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        }
      }
      return;
    }

    // Selective TLS MITM for allowlisted LLM hosts
    if (config.verbose) console.log(`[MITM]   ${host}:${port}`);
    try {
      const secureContext = await certManager.getTlsContextForHost(host);
      if (clientSocket.destroyed) return;

      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');

      const tlsSocket = new tls.TLSSocket(clientSocket, {
        isServer: true,
        secureContext,
        ALPNProtocols: ['http/1.1'],
      });

      if (activeSockets) {
        activeSockets.add(tlsSocket);
        tlsSocket.once('close', () => activeSockets.delete(tlsSocket));
      }

      // Attach error handler BEFORE handshake completes (e.g. if client rejects CA)
      tlsSocket.on('error', (err) => {
        if (config.verbose) console.error(`[TLS ERR] ${host}:${port} -> ${err.message}`);
        if (!tlsSocket.destroyed) tlsSocket.destroy();
        if (!clientSocket.destroyed) clientSocket.destroy();
      });

      // Tag socket with MITM target so internal http.Server knows the upstream host/port
      (tlsSocket as tls.TLSSocket & { __mitmHost?: string; __mitmPort?: number }).__mitmHost = host;
      (tlsSocket as tls.TLSSocket & { __mitmHost?: string; __mitmPort?: number }).__mitmPort = port;

      if (head && head.length > 0) {
        tlsSocket.unshift(head);
      }

      mitmHttpServer.emit('connection', tlsSocket);
    } catch {
      if (!clientSocket.destroyed) {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      }
    }
  };
}
