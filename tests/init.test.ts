import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runInitWizard } from '../src/init.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('heimdall init wizard', () => {
  it('writes config, generates merged ca-bundle.pem with extra CA, and passes SQLite check in --yes mode', async () => {
    const configDir = makeTempDir('heimdall-init-cfg-');
    const dataDir = makeTempDir('heimdall-init-data-');
    const configPath = path.join(configDir, 'config.json');
    const extraCaPath = path.join(configDir, 'corp-ca.pem');
    const fakeCorpCa = '-----BEGIN CERTIFICATE-----\nTESTCORPCA\n-----END CERTIFICATE-----\n';
    fs.writeFileSync(extraCaPath, fakeCorpCa, 'utf8');

    const res = await runInitWizard({
      config: configPath,
      dataDir,
      port: 9100,
      uiPort: 9101,
      upstream: 'http://proxy.corp.local:8080',
      auth: 'negotiate',
      bypass: '127.0.0.1,localhost,.corp.local',
      extraCa: extraCaPath,
      useSystemCa: true,
      skipChecks: false,
      yes: true,
    });

    expect(res.configPath).toBe(configPath);
    expect(res.dataDir).toBe(dataDir);
    expect(res.checks.sqlite).toBe('ok');
    expect(res.caCertPath).toBe(path.join(dataDir, 'ca-cert.pem'));
    expect(res.caBundlePath).toBe(path.join(dataDir, 'ca-bundle.pem'));
    expect(fs.existsSync(res.caCertPath!)).toBe(true);
    expect(fs.existsSync(res.caBundlePath!)).toBe(true);

    const bundle = fs.readFileSync(res.caBundlePath!, 'utf8');
    expect(bundle).toContain('TESTCORPCA');

    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(saved.proxyPort).toBe(9100);
    expect(saved.uiPort).toBe(9101);
    expect(saved.dataDir).toBe(dataDir);
    expect(saved.upstreamProxy).toMatchObject({
      url: 'http://proxy.corp.local:8080',
      auth: 'negotiate',
      bypass: ['127.0.0.1', 'localhost', '.corp.local'],
      caFile: extraCaPath,
      useSystemCa: true,
    });

    // Re-running init --yes with no overrides preserves existing values
    const res2 = await runInitWizard({
      config: configPath,
      yes: true,
      skipChecks: true,
    });
    expect(res2.config.proxyPort).toBe(9100);
    expect(res2.config.uiPort).toBe(9101);
    expect(res2.config.dataDir).toBe(dataDir);
    expect(res2.config.upstreamProxy?.url).toBe('http://proxy.corp.local:8080');
  });

  it('supports --config-dir and initializes both config.default.json and config.json there', async () => {
    const configDir = makeTempDir('heimdall-init-cfgdir-');
    const dataDir = makeTempDir('heimdall-init-datadir-');

    const res = await runInitWizard({
      configDir,
      dataDir,
      skipChecks: true,
      yes: true,
    });

    expect(res.configDir).toBe(configDir);
    expect(res.configPath).toBe(path.join(configDir, 'config.json'));
    expect(fs.existsSync(path.join(configDir, 'config.json'))).toBe(true);
    expect(fs.existsSync(path.join(configDir, 'config.default.json'))).toBe(true);
  });
});
