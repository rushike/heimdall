import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import forge from 'node-forge';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createDefaultRegistry, type TrackedEvent } from '../src/parsers/index.js';
import { handleHttpRequest } from '../src/proxy/forward.js';
import { startProxyServer, type ProxyServerInstance } from '../src/proxy/server.js';

function makeSelfSignedCert(commonName: string): { cert: string; key: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey);
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  cert.setSubject([{ name: 'commonName', value: commonName }]);
  cert.setIssuer([{ name: 'commonName', value: commonName }]);
  cert.setExtensions([
    { name: 'subjectAltName', altNames: [{ type: 2, value: commonName }, { type: 7, ip: '127.0.0.1' }] },
  ]);
  cert.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
  return { cert: forge.pki.certificateToPem(cert), key: privateKey };
}

describe('Fail-Open Proxy Core', () => {
  let tmpDir: string;
  let mockHttpsServer: https.Server;
  let mockHttpsPort: number;
  let mockHttpsCertPem: string;
  let proxy: ProxyServerInstance;
  const recordedEvents: TrackedEvent[] = [];
  let throwOnTrack = false;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-test-'));
    const upstreamCert = makeSelfSignedCert('localhost');
    mockHttpsCertPem = upstreamCert.cert;

    mockHttpsServer = https.createServer(
      { key: upstreamCert.key, cert: upstreamCert.cert },
      (req, res) => {
        if (req.url === '/malformed') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{not-valid-json');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-test',
            model: 'gpt-4o-mini',
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
            usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
          }),
        );
      },
    );

    await new Promise<void>((resolve) => mockHttpsServer.listen(0, '127.0.0.1', resolve));
    mockHttpsPort = (mockHttpsServer.address() as AddressInfo).port;

    const registry = createDefaultRegistry();
    const config = loadConfig({
      dataDir: tmpDir,
      proxyPort: 0,
      uiPort: 0,
      llmHosts: ['api.openai.com'],
    });

    proxy = await startProxyServer(config, (exchange) => {
      if (throwOnTrack) {
        throw new Error('Simulated DB/tracker failure');
      }
      recordedEvents.push(registry.normalize(exchange));
    });
  });

  afterAll(async () => {
    await proxy.close();
    mockHttpsServer.closeAllConnections();
    await new Promise<void>((resolve) => mockHttpsServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('blindly TCP-tunnels non-LLM hosts via CONNECT without TLS interception', async () => {
    const resText = await new Promise<string>((resolve, reject) => {
      const connectReq = http.request({
        host: '127.0.0.1',
        port: proxy.port,
        method: 'CONNECT',
        path: `127.0.0.1:${mockHttpsPort}`,
      });

      connectReq.on('connect', (res, socket) => {
        expect(res.statusCode).toBe(200);
        const tlsSocket = tls.connect(
          {
            socket,
            servername: 'localhost',
            ca: mockHttpsCertPem, // Only trusts upstream's self-signed cert, NOT proxy CA!
          },
          () => {
            const peerCert = tlsSocket.getPeerCertificate();
            expect(peerCert.subject.CN).toBe('localhost');
            tlsSocket.write('GET /v1/chat/completions HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
          },
        );
        let data = '';
        tlsSocket.on('data', (chunk) => {
          data += chunk.toString('utf8');
        });
        tlsSocket.on('end', () => resolve(data));
        tlsSocket.on('error', reject);
      });

      connectReq.on('error', reject);
      connectReq.end();
    });

    expect(resText).toContain('"id":"chatcmpl-test"');
  });

  it('intercepts allowlisted LLM hosts via CONNECT MITM using local Root CA', async () => {
    // Start a dedicated proxy where 127.0.0.1 is allowlisted? No—127.0.0.1 is self-loop guarded only on proxy.port.
    // Allowlist 'localhost' in a separate proxy instance for MITM test.
    const mitmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-mitm-'));
    const mitmEvents: TrackedEvent[] = [];
    const registry = createDefaultRegistry();
    const mitmProxy = await startProxyServer(
      loadConfig({ dataDir: mitmDir, proxyPort: 0, llmHosts: ['localhost'] }),
      (ex) => mitmEvents.push(registry.normalize(ex)),
    );

    try {
      // Upstream plain HTTP server on localhost isn't HTTPS, so test MITM handshake + cert issuance directly
      const peerCn = await new Promise<string>((resolve, reject) => {
        const connectReq = http.request({
          host: '127.0.0.1',
          port: mitmProxy.port,
          method: 'CONNECT',
          path: 'localhost:443',
        });

        connectReq.on('connect', (res, socket) => {
          expect(res.statusCode).toBe(200);
          const tlsSocket = tls.connect(
            {
              socket,
              servername: 'localhost',
              ca: mitmProxy.ca.certPem, // Must validate against proxy's Root CA
            },
            () => {
              const cert = tlsSocket.getPeerCertificate();
              tlsSocket.end();
              resolve(cert.subject.CN);
            },
          );
          tlsSocket.on('error', reject);
        });
        connectReq.on('error', reject);
        connectReq.end();
      });

      expect(peerCn).toBe('localhost');
    } finally {
      await mitmProxy.close();
      fs.rmSync(mitmDir, { recursive: true, force: true });
    }
  });

  it('remains fail-open when tracker throws or upstream returns malformed JSON', async () => {
    // Point reverse proxy to our local HTTP mock server via /proxy/http/...
    const mockHttp = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{broken-json-payload');
    });
    await new Promise<void>((resolve) => mockHttp.listen(0, '127.0.0.1', resolve));
    const mockHttpPort = (mockHttp.address() as AddressInfo).port;

    throwOnTrack = true;
    try {
      const body = await new Promise<string>((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${proxy.port}/proxy/http/127.0.0.1:${mockHttpPort}/v1/chat/completions`, (res) => {
            expect(res.statusCode).toBe(200);
            let out = '';
            res.on('data', (c) => (out += c.toString('utf8')));
            res.on('end', () => resolve(out));
          })
          .on('error', reject);
      });
      expect(body).toBe('{broken-json-payload');
    } finally {
      throwOnTrack = false;
      await new Promise<void>((resolve) => mockHttp.close(() => resolve()));
    }
  });

  it('rewrites Host header and redacts ?key= query params', async () => {
    let seenHost = '';
    const mockHttp = http.createServer((req, res) => {
      seenHost = req.headers.host || '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'gemini-2.5-flash', usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 } }));
    });
    await new Promise<void>((resolve) => mockHttp.listen(0, '127.0.0.1', resolve));
    const mockHttpPort = (mockHttp.address() as AddressInfo).port;

    const beforeCount = recordedEvents.length;
    try {
      await new Promise<void>((resolve, reject) => {
        http
          .get(
            `http://127.0.0.1:${proxy.port}/proxy/http/127.0.0.1:${mockHttpPort}/v1beta/models/gemini-2.5-flash:generateContent?key=AIzaSecret123`,
            (res) => {
              res.resume();
              res.on('end', resolve);
            },
          )
          .on('error', reject);
      });

      // Give tap event a tick to flush
      await new Promise((r) => setTimeout(r, 25));
      expect(seenHost).toBe(`127.0.0.1:${mockHttpPort}`);
      const ev = recordedEvents[beforeCount];
      expect(ev.path).toContain('key=REDACTED');
      expect(ev.path).not.toContain('AIzaSecret123');
      expect(ev.total_tokens).toBe(8);
    } finally {
      await new Promise<void>((resolve) => mockHttp.close(() => resolve()));
    }
  });
});

// Keep unused import check clean
void handleHttpRequest;
