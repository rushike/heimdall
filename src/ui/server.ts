import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProxyConfig } from '../config.js';
import type { HeimdallDB } from '../db/sqlite.js';
import type { TrackedEvent } from '../parsers/types.js';

export interface UiServerInstance {
  server: http.Server;
  port: number;
  emitEvent: (event: TrackedEvent) => void;
  close: () => Promise<void>;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

function resolvePublicDir(): string {
  const local = path.join(__dirname, 'public');
  if (fs.existsSync(path.join(local, 'index.html'))) return local;
  // When running via tsx directly from src/ui/server.ts, serve Vite output from dist/ui/public
  const distPublic = path.resolve(__dirname, '../../dist/ui/public');
  if (fs.existsSync(path.join(distPublic, 'index.html'))) return distPublic;
  return local;
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function parseSinceMs(url: URL): number {
  const sinceSecParam = url.searchParams.get('sinceSec');
  if (sinceSecParam !== null && sinceSecParam !== '') {
    const sec = Number(sinceSecParam);
    if (Number.isFinite(sec) && sec > 0) return Date.now() - sec * 1000;
    return 0;
  }
  const sinceHours = Number(url.searchParams.get('sinceHours') ?? '24');
  if (Number.isFinite(sinceHours) && sinceHours > 0) {
    return Date.now() - sinceHours * 60 * 60 * 1000;
  }
  return 0;
}

function parseBucketMs(url: URL): number | undefined {
  const bucketSecParam = url.searchParams.get('bucketSec');
  if (bucketSecParam !== null && bucketSecParam !== '' && bucketSecParam !== 'auto') {
    const sec = Number(bucketSecParam);
    if (Number.isFinite(sec) && sec >= 1) return Math.floor(sec * 1000);
  }
  const bucketMsParam = url.searchParams.get('bucketMs');
  if (bucketMsParam !== null && bucketMsParam !== '' && bucketMsParam !== 'auto') {
    const ms = Number(bucketMsParam);
    if (Number.isFinite(ms) && ms >= 1000) return Math.floor(ms);
  }
  return undefined;
}

function tryServeStatic(
  publicDir: string,
  pathname: string,
  res: http.ServerResponse,
): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const resolved = path.resolve(publicDir, rel);
  const rootPrefix = publicDir.endsWith(path.sep) ? publicDir : publicDir + path.sep;
  if (resolved !== publicDir && !resolved.startsWith(rootPrefix)) {
    return false;
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;

  const ext = path.extname(resolved).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const cacheControl = rel.startsWith('assets/')
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';

  res.writeHead(200, {
    'content-type': contentType,
    'cache-control': cacheControl,
  });
  fs.createReadStream(resolved).pipe(res);
  return true;
}

export async function startUiServer(
  config: ProxyConfig,
  db: HeimdallDB,
): Promise<UiServerInstance> {
  const publicDir = resolvePublicDir();
  const emitter = new EventEmitter();
  const sseClients = new Set<http.ServerResponse>();

  const onEvent = (ev: TrackedEvent) => {
    const payload = `data: ${JSON.stringify(ev)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };
  emitter.on('tracked', onEvent);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${config.host}:${config.uiPort}`);

    if (url.pathname === '/api/stats') {
      const sinceMs = parseSinceMs(url);
      const overall = db.getOverallStats(sinceMs);
      const byModel = db.getSummaryStats('model', sinceMs);
      const byClient = db.getSummaryStats('client_hint', sinceMs);
      const byProvider = db.getSummaryStats('provider', sinceMs);
      const byTag = db.getSummaryStats('conv_tag', sinceMs);
      const byConv = db.getSummaryStats('conv_id', sinceMs);
      sendJson(res, 200, { overall, byModel, byClient, byProvider, byTag, byConv });
      return;
    }

    if (url.pathname === '/api/timeseries') {
      const sinceMs = parseSinceMs(url);
      const bucketMs = parseBucketMs(url);
      const model = url.searchParams.get('model') || undefined;
      const client = url.searchParams.get('client') || undefined;
      sendJson(res, 200, db.getTimeSeries({ sinceMs, bucketMs, model, client }));
      return;
    }

    if (url.pathname === '/api/requests') {
      const limit = Number(url.searchParams.get('limit') || '100');
      const provider = url.searchParams.get('provider') || undefined;
      const model = url.searchParams.get('model') || undefined;
      const client = url.searchParams.get('client') || undefined;
      const rows = db.getRecentRequests({ limit, provider, model, client });
      sendJson(res, 200, { requests: rows });
      return;
    }

    if (url.pathname.startsWith('/api/requests/')) {
      const rest = url.pathname.slice('/api/requests/'.length);
      if (rest.endsWith('/context')) {
        const id = decodeURIComponent(rest.slice(0, -'/context'.length));
        const includeResponse = url.searchParams.get('includeResponse') !== '0';
        const ctx = db.getEntireContext(id, { includeResponse });
        if (!ctx) {
          sendJson(res, 404, { error: 'Context unavailable (missing row or request_refs)' });
          return;
        }
        sendJson(res, 200, ctx);
        return;
      }

      const id = decodeURIComponent(rest);
      const item = db.getRequestById(id);
      if (!item) {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }
      sendJson(res, 200, item);
      return;
    }

    if (url.pathname === '/api/stream') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    if (!url.pathname.startsWith('/api/') && tryServeStatic(publicDir, url.pathname, res)) {
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.uiPort, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;

  return {
    server,
    port: addr.port,
    emitEvent: (ev: TrackedEvent) => emitter.emit('tracked', ev),
    close: async () => {
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
