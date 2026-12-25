import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import forge from 'node-forge';

export interface RootCA {
  certPem: string;
  keyPem: string;
  certPath: string;
  keyPath: string;
  bundlePath: string;
}

function randomSerialHex(): string {
  // Positive 16-byte serial number (clear MSB so ASN.1 INTEGER is always positive)
  const buf = crypto.randomBytes(16);
  buf[0] &= 0x7f;
  if (buf[0] === 0) buf[0] = 0x01;
  return buf.toString('hex');
}

function generateRsaKeyPairPem(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { privateKeyPem: privateKey, publicKeyPem: publicKey };
}

export interface EnsureRootCAOptions {
  /** Optional corporate CA certificate or PEM bundle to merge into ca-bundle.pem */
  extraCaPath?: string | null;
  /** Optional (macOS only): also merge certs from SystemRootCertificates.keychain & System.keychain */
  includeSystemKeychain?: boolean;
}

function readMacosSystemKeychainPems(): string {
  if (process.platform !== 'darwin') return '';
  const keychains = [
    '/System/Library/Keychains/SystemRootCertificates.keychain',
    '/Library/Keychains/System.keychain',
  ];
  const chunks: string[] = [];
  for (const kc of keychains) {
    if (!fs.existsSync(kc)) continue;
    try {
      const pem = execFileSync('security', ['find-certificate', '-a', '-p', kc], {
        encoding: 'utf8',
        timeout: 10000,
      });
      if (pem.trim()) chunks.push(pem.trim());
    } catch {
      // Skip unreadable keychain
    }
  }
  return chunks.join('\n');
}

export function ensureRootCA(dataDir: string, options: EnsureRootCAOptions = {}): RootCA {
  fs.mkdirSync(dataDir, { recursive: true });
  const certPath = path.join(dataDir, 'ca-cert.pem');
  const keyPath = path.join(dataDir, 'ca-key.pem');
  const bundlePath = path.join(dataDir, 'ca-bundle.pem');

  let certPem: string;
  let keyPem: string;

  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    certPem = fs.readFileSync(certPath, 'utf8');
    keyPem = fs.readFileSync(keyPath, 'utf8');
  } else {
    const { privateKeyPem, publicKeyPem } = generateRsaKeyPairPem();
    const privateKey = forge.pki.privateKeyFromPem(privateKeyPem);
    const publicKey = forge.pki.publicKeyFromPem(publicKeyPem);

    const cert = forge.pki.createCertificate();
    cert.publicKey = publicKey;
    cert.serialNumber = randomSerialHex();

    const now = new Date();
    cert.validity.notBefore = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    cert.validity.notAfter = new Date(now.getTime() + 10 * 365 * 24 * 60 * 60 * 1000);

    const attrs = [
      { name: 'commonName', value: 'Heimdall Local Root CA' },
      { name: 'organizationName', value: 'heimdall' },
    ];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);

    cert.setExtensions([
      { name: 'basicConstraints', cA: true, critical: true },
      {
        name: 'keyUsage',
        keyCertSign: true,
        cRLSign: true,
        digitalSignature: true,
        critical: true,
      },
      { name: 'subjectKeyIdentifier' },
    ]);

    cert.sign(privateKey, forge.md.sha256.create());

    certPem = forge.pki.certificateToPem(cert);
    keyPem = privateKeyPem;

    fs.writeFileSync(certPath, certPem, { mode: 0o644 });
    fs.writeFileSync(keyPath, keyPem, { mode: 0o600 });
  }

  const extraParts: string[] = [];
  if (options.includeSystemKeychain) {
    const macPems = readMacosSystemKeychainPems();
    if (macPems) extraParts.push(macPems);
  }
  if (options.extraCaPath) {
    const resolvedExtra = path.resolve(options.extraCaPath);
    if (!fs.existsSync(resolvedExtra)) {
      throw new Error(`Extra CA certificate file not found: ${resolvedExtra}`);
    }
    extraParts.push(fs.readFileSync(resolvedExtra, 'utf8'));
  }

  ensureCaBundle(bundlePath, certPem, extraParts.length > 0 ? extraParts.join('\n') : null);
  return { certPem, keyPem, certPath, keyPath, bundlePath };
}

/**
 * Combines Node's built-in root CAs, an optional extra corporate CA bundle, and our
 * local Root CA so non-Node runtimes (Python requests/httpx, curl, Go) using
 * SSL_CERT_FILE / REQUESTS_CA_BUNDLE still trust both internal and external HTTPS hosts.
 */
export function ensureCaBundle(
  bundlePath: string,
  caCertPem: string,
  extraCaPem?: string | null,
): void {
  const parts = [tls.rootCertificates.join('\n')];
  if (extraCaPem && extraCaPem.trim()) {
    parts.push(extraCaPem.trim());
  }
  parts.push(caCertPem.trim());
  const combined = `${parts.join('\n')}\n`;
  if (!fs.existsSync(bundlePath) || fs.readFileSync(bundlePath, 'utf8') !== combined) {
    fs.writeFileSync(bundlePath, combined, { mode: 0o644 });
  }
}

export class CertManager {
  private readonly caCert: forge.pki.Certificate;
  private readonly caKey: forge.pki.rsa.PrivateKey;
  private readonly caCertPem: string;
  private readonly leafKeyPem: string;
  private readonly leafPublicKey: forge.pki.PublicKey;
  private readonly cache = new Map<string, tls.SecureContext>();
  private readonly inFlight = new Map<string, Promise<tls.SecureContext>>();
  private readonly maxCacheSize: number;

  constructor(ca: RootCA, maxCacheSize = 500) {
    this.caCertPem = ca.certPem;
    this.caCert = forge.pki.certificateFromPem(ca.certPem);
    this.caKey = forge.pki.privateKeyFromPem(ca.keyPem) as forge.pki.rsa.PrivateKey;
    this.maxCacheSize = maxCacheSize;

    // Shared leaf keypair generated once via native C++ crypto to keep per-host signing <1ms
    const { privateKeyPem, publicKeyPem } = generateRsaKeyPairPem();
    this.leafKeyPem = privateKeyPem;
    this.leafPublicKey = forge.pki.publicKeyFromPem(publicKeyPem);
  }

  async getTlsContextForHost(hostname: string): Promise<tls.SecureContext> {
    const key = hostname.toLowerCase();
    const cached = this.cache.get(key);
    if (cached) {
      // Refresh LRU order
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached;
    }

    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const promise = Promise.resolve().then(() => {
      const ctx = this.createSecureContext(key);
      if (this.cache.size >= this.maxCacheSize) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey !== undefined) {
          this.cache.delete(oldestKey);
        }
      }
      this.cache.set(key, ctx);
      this.inFlight.delete(key);
      return ctx;
    });

    this.inFlight.set(key, promise);
    return promise;
  }

  private createSecureContext(hostname: string): tls.SecureContext {
    const cert = forge.pki.createCertificate();
    cert.publicKey = this.leafPublicKey;
    cert.serialNumber = randomSerialHex();

    const now = new Date();
    // Validity <= 398 days for macOS/BoringSSL leaf cert compliance
    cert.validity.notBefore = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    cert.validity.notAfter = new Date(now.getTime() + 390 * 24 * 60 * 60 * 1000);

    cert.setSubject([{ name: 'commonName', value: hostname }]);
    cert.setIssuer(this.caCert.subject.attributes);

    const altName =
      net.isIP(hostname) !== 0
        ? { type: 7, ip: hostname }
        : { type: 2, value: hostname };

    cert.setExtensions([
      { name: 'basicConstraints', cA: false, critical: true },
      {
        name: 'keyUsage',
        digitalSignature: true,
        keyEncipherment: true,
        critical: true,
      },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [altName] },
    ]);

    cert.sign(this.caKey, forge.md.sha256.create());
    const leafCertPem = forge.pki.certificateToPem(cert);

    return tls.createSecureContext({
      key: this.leafKeyPem,
      cert: `${leafCertPem}\n${this.caCertPem}`,
    });
  }
}
