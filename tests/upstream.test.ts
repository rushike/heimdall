import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  defaultNegotiateFactory,
  loadExtraCaOption,
  openUpstreamTunnel,
  parseAuthenticateHeader,
  shouldBypassUpstream,
  type NegotiateSessionFactory,
} from '../src/proxy/upstream.js';

const servers: Array<http.Server | net.Server> = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          if ('closeAllConnections' in s && typeof s.closeAllConnections === 'function') {
            s.closeAllConnections();
          }
          s.close(() => resolve());
        }),
    ),
  );
});

describe('upstream proxy helpers and CONNECT tunneling', () => {
  it('matches bypass patterns accurately', () => {
    const proxy = { url: 'http://corp:8080', bypass: ['localhost', '127.0.0.1', '*.internal'] };
    expect(shouldBypassUpstream('localhost', proxy)).toBe(true);
    expect(shouldBypassUpstream('127.0.0.1', proxy)).toBe(true);
    expect(shouldBypassUpstream('api.internal', proxy)).toBe(true);
    expect(shouldBypassUpstream('api.openai.com', proxy)).toBe(false);
    expect(shouldBypassUpstream('api.openai.com', null)).toBe(true);
  });

  it('parses Negotiate and Basic Proxy-Authenticate headers', () => {
    expect(parseAuthenticateHeader('Negotiate')).toEqual({
      hasNegotiate: true,
      hasBasic: false,
      negotiateToken: null,
    });
    expect(parseAuthenticateHeader(['Negotiate abc123==', 'Basic realm="corp"'])).toEqual({
      hasNegotiate: true,
      hasBasic: true,
      negotiateToken: 'abc123==',
    });
  });

  it('performs Negotiate (Kerberos/SPNEGO) 407 handshake and tunnels traffic', async () => {
    // Echo TCP target server
    const target = net.createServer((sock) => {
      sock.on('data', (chunk) => sock.write(Buffer.concat([Buffer.from('echo:'), chunk])));
    });
    servers.push(target);
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetPort = (target.address() as AddressInfo).port;

    const seenAuthHeaders: Array<string | undefined> = [];

    // Mock corporate upstream proxy handling multi-round Negotiate over a single kept-alive TCP socket
    const proxy = net.createServer((clientSocket) => {
      let buf = '';
      let tunneled = false;

      const onData = (chunk: Buffer) => {
        if (tunneled) return;
        buf += chunk.toString('latin1');
        const sep = buf.indexOf('\r\n\r\n');
        if (sep === -1) return;

        const headerText = buf.slice(0, sep);
        buf = buf.slice(sep + 4);
        const lines = headerText.split('\r\n');
        const authLine = lines.find((l) => l.toLowerCase().startsWith('proxy-authorization:'));
        const auth = authLine ? authLine.slice(authLine.indexOf(':') + 1).trim() : undefined;
        seenAuthHeaders.push(auth);

        if (!auth) {
          clientSocket.write(
            'HTTP/1.1 407 Proxy Authentication Required\r\n' +
              'Proxy-Authenticate: Negotiate\r\n' +
              'Content-Length: 0\r\n' +
              'Connection: keep-alive\r\n\r\n',
          );
          return;
        }

        if (auth === 'Negotiate TOKEN_ROUND_1') {
          clientSocket.write(
            'HTTP/1.1 407 Proxy Authentication Required\r\n' +
              'Proxy-Authenticate: Negotiate SERVER_CHALLENGE_1\r\n' +
              'Content-Length: 0\r\n' +
              'Connection: keep-alive\r\n\r\n',
          );
          return;
        }

        if (auth === 'Negotiate TOKEN_ROUND_2') {
          tunneled = true;
          clientSocket.off('data', onData);
          const upstream = net.connect(targetPort, '127.0.0.1', () => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (buf.length > 0) upstream.write(Buffer.from(buf, 'latin1'));
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
          });
          upstream.on('error', () => clientSocket.destroy());
          return;
        }

        clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      };

      clientSocket.on('data', onData);
    });
    servers.push(proxy);
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxy.address() as AddressInfo).port;

    const seenChallenges: string[] = [];
    const mockNegotiateFactory: NegotiateSessionFactory = async (proxyHost, spn) => {
      expect(proxyHost).toBe('127.0.0.1');
      expect(spn).toBe('HTTP@proxy.corp.local');
      let round = 0;
      return {
        async step(challenge: string) {
          seenChallenges.push(challenge);
          round += 1;
          return `TOKEN_ROUND_${round}`;
        },
      };
    };

    const { socket } = await openUpstreamTunnel(
      '127.0.0.1',
      targetPort,
      {
        url: `http://127.0.0.1:${proxyPort}`,
        auth: 'negotiate',
        spn: 'HTTP@proxy.corp.local',
      },
      mockNegotiateFactory,
    );

    const reply = await new Promise<string>((resolve) => {
      socket.once('data', (d) => resolve(d.toString('utf8')));
      socket.write('ping');
    });
    socket.destroy();

    expect(reply).toBe('echo:ping');
    expect(seenChallenges).toEqual(['', 'SERVER_CHALLENGE_1']);
    expect(seenAuthHeaders).toEqual(['Negotiate TOKEN_ROUND_1', 'Negotiate TOKEN_ROUND_2']);
  });

  it('supports Basic auth on 407 challenge and forwards CONNECT tunnel', async () => {
    const target = net.createServer((sock) => sock.end('ok'));
    servers.push(target);
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetPort = (target.address() as AddressInfo).port;

    const expected = `Basic ${Buffer.from('alice:secret').toString('base64')}`;
    const proxy = http.createServer();
    proxy.on('connect', (req, clientSocket) => {
      if (req.headers['proxy-authorization'] !== expected) {
        clientSocket.write(
          'HTTP/1.1 407 Proxy Authentication Required\r\n' +
            'Proxy-Authenticate: Basic realm="corp"\r\n' +
            'Content-Length: 0\r\n' +
            'Connection: close\r\n\r\n',
        );
        clientSocket.end();
        return;
      }
      const upstream = net.connect(targetPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.pipe(clientSocket);
      });
    });
    servers.push(proxy);
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxy.address() as AddressInfo).port;

    const { socket } = await openUpstreamTunnel('127.0.0.1', targetPort, {
      url: `http://127.0.0.1:${proxyPort}`,
      auth: 'auto',
      username: 'alice',
      password: 'secret',
    });

    const data = await new Promise<string>((resolve) => {
      socket.once('data', (d) => resolve(d.toString('utf8')));
    });
    socket.destroy();
    expect(data).toBe('ok');
  });

  it('stops after max retries to prevent infinite 407 loops', async () => {
    const proxy = http.createServer();
    proxy.on('connect', (_req, clientSocket) => {
      clientSocket.write(
        'HTTP/1.1 407 Proxy Authentication Required\r\n' +
          'Proxy-Authenticate: Negotiate\r\n' +
          'Content-Length: 0\r\n' +
          'Connection: close\r\n\r\n',
      );
      clientSocket.end();
    });
    servers.push(proxy);
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxy.address() as AddressInfo).port;

    const mockFactory: NegotiateSessionFactory = async () => ({
      async step() {
        return 'BAD_TOKEN';
      },
    });

    await expect(
      openUpstreamTunnel(
        'example.com',
        443,
        { url: `http://127.0.0.1:${proxyPort}`, auth: 'negotiate' },
        mockFactory,
      ),
    ).rejects.toThrow(/after 3 attempts/i);
  });

  it('loads extra CA PEM alongside root certificates and errors on missing file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-ca-'));
    try {
      const caPath = path.join(dir, 'corp-ca.pem');
      const fakePem = '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n';
      fs.writeFileSync(caPath, fakePem, 'utf8');

      expect(loadExtraCaOption(null)).toBeUndefined();
      const loaded = loadExtraCaOption(caPath);
      expect(Array.isArray(loaded)).toBe(true);
      expect(loaded!.at(-1)).toBe(fakePem);

      expect(() => loadExtraCaOption(path.join(dir, 'missing.pem'))).toThrow(/not found/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports tokenCommand containing spaces and arguments', async () => {
    const cmd = `${process.execPath} -e "process.stdout.write(process.argv[1] + ':' + process.argv[2])"`;
    const session = await defaultNegotiateFactory('proxy.corp.local', 'HTTP@proxy.corp.local', cmd);
    const out = await session.step('CHALLENGE');
    expect(out).toBe('HTTP@proxy.corp.local:CHALLENGE');
  });
});
