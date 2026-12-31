import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { ProxyConfig } from '../config.js';
import { CertManager, ensureRootCA, type RootCA } from '../tls/ca.js';
import { createConnectHandler } from './connect.js';
import { clearCachedUpstreamAgents, handleHttpRequest, type RawExchange } from './forward.js';

export interface ProxyServerInstance {
  server: http.Server;
  mitmServer: http.Server;
  ca: RootCA;
  port: number;
  close: () => Promise<void>;
}

export async function startProxyServer(
  config: ProxyConfig,
  onExchange?: (exchange: RawExchange) => void,
): Promise<ProxyServerInstance> {
  const ca = ensureRootCA(config.dataDir, { extraCaPath: config.upstreamProxy?.caFile });
  const certManager = new CertManager(ca);

  const mitmServer = http.createServer((req, res) => {
    const sock = req.socket as unknown as { __mitmHost?: string; __mitmPort?: number };
    handleHttpRequest(req, res, {
      routingMode: 'mitm',
      mitmHost: sock.__mitmHost,
      mitmPort: sock.__mitmPort,
      config,
      onExchange,
    });
  });

  mitmServer.on('clientError', (_err, socket) => {
    if (!socket.destroyed) socket.destroy();
  });

  const server = http.createServer((req, res) => {
    const isForwardAbsolute =
      typeof req.url === 'string' && (req.url.startsWith('http://') || req.url.startsWith('https://'));
    handleHttpRequest(req, res, {
      routingMode: isForwardAbsolute ? 'forward' : 'reverse',
      config,
      onExchange,
    });
  });

  const activeSockets = new Set<Duplex>();

  server.on('connect', createConnectHandler(config, certManager, mitmServer, activeSockets));
  server.on('clientError', (_err, socket) => {
    if (!socket.destroyed) socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.proxyPort, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;

  return {
    server,
    mitmServer,
    ca,
    port: addr.port,
    close: async () => {
      for (const sock of activeSockets) {
        if (!sock.destroyed) sock.destroy();
      }
      activeSockets.clear();
      clearCachedUpstreamAgents();
      mitmServer.closeAllConnections();
      if (mitmServer.listening) {
        await new Promise<void>((resolve) => mitmServer.close(() => resolve()));
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
