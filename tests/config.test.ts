import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_INSPECT_BYTES,
  applyConfigAssignments,
  ensureConfigFiles,
  getConfigValueByPath,
  loadConfig,
} from '../src/config.js';

const ORIGINAL_ENV = { ...process.env };

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) {
      delete process.env[key];
    }
  }
  for (const [k, v] of Object.entries(ORIGINAL_ENV)) {
    process.env[k] = v;
  }
}

describe('proxy resource defaults and unified config', () => {
  afterEach(() => {
    restoreEnv();
  });

  it('limits per-exchange body inspection to 50 MiB and enables captureBodies by default', () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-cfg-'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-data-'));
    process.env.HEIMDALL_CONFIG_DIR = configDir;
    try {
      expect(DEFAULT_MAX_INSPECT_BYTES).toBe(50 * 1024 * 1024);
      const cfg = loadConfig({ dataDir });
      expect(cfg.maxInspectBytes).toBe(DEFAULT_MAX_INSPECT_BYTES);
      expect(cfg.captureBodies).toBe(true);
    } finally {
      fs.rmSync(configDir, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('initializes config.default.json and config.json once without overwriting user edits', () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-cfg-'));
    try {
      const first = ensureConfigFiles(configDir);
      expect(first.createdConfig).toBe(true);
      expect(fs.existsSync(first.defaultPath)).toBe(true);
      expect(fs.existsSync(first.configPath)).toBe(true);

      // Simulate user editing config.json and outdated config.default.json
      const userCfg = { proxyPort: 9999, verbose: true };
      fs.writeFileSync(first.configPath, JSON.stringify(userCfg, null, 2));
      fs.writeFileSync(first.defaultPath, '{"outdated":true}');

      const second = ensureConfigFiles(configDir);
      expect(second.createdConfig).toBe(false);
      expect(JSON.parse(fs.readFileSync(second.configPath, 'utf8'))).toEqual(userCfg);
      expect(JSON.parse(fs.readFileSync(second.defaultPath, 'utf8')).proxyPort).toBe(8787);
    } finally {
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  });

  it('respects precedence: CLI overrides > HEIMDALL_* env > config.json > defaults', () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-cfg-'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-data-'));
    process.env.HEIMDALL_CONFIG_DIR = configDir;
    try {
      fs.writeFileSync(
        path.join(configDir, 'config.json'),
        JSON.stringify({
          proxyPort: 9001,
          uiPort: 9002,
          captureBodies: false,
          upstreamProxy: {
            url: 'http://corp-proxy:8080',
            auth: 'negotiate',
            bypass: ['localhost'],
          },
          rules: [{ match: 'blocked.example.com', status: 403 }],
        }),
      );

      process.env.HEIMDALL_PORT = '9101';
      process.env.HEIMDALL_NO_PROXY = '127.0.0.1,*.internal';

      const cfg = loadConfig({ dataDir, uiPort: 9202 });
      expect(cfg.proxyPort).toBe(9101); // env beats config.json
      expect(cfg.uiPort).toBe(9202); // explicit override beats config.json
      expect(cfg.captureBodies).toBe(false); // from config.json
      expect(cfg.upstreamProxy?.url).toBe('http://corp-proxy:8080');
      expect(cfg.upstreamProxy?.auth).toBe('negotiate');
      expect(cfg.upstreamProxy?.bypass).toEqual(['localhost', '127.0.0.1', '*.internal']);
      expect(cfg.rules).toEqual([{ match: 'blocked.example.com', status: 403 }]);
    } finally {
      fs.rmSync(configDir, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('applies scalar, dotted nested, null, and JSON file assignments with replace semantics', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-cfg-write-'));
    try {
      const configPath = path.join(dir, 'config.json');
      const hostsPath = path.join(dir, 'llmhosts.json');
      const rulesPath = path.join(dir, 'rules.json');

      fs.writeFileSync(
        configPath,
        JSON.stringify({ proxyPort: 8787, host: '127.0.0.1', llmHosts: ['old.example.com'] }),
      );
      fs.writeFileSync(hostsPath, JSON.stringify(['api.openai.com', 'api.anthropic.com']));
      fs.writeFileSync(
        rulesPath,
        JSON.stringify([{ match: 'telemetry.example.com', status: 200, body: { ok: true } }]),
      );

      const res = applyConfigAssignments(configPath, [
        'dataDir=/etc/heimdall',
        'proxyPort=9090',
        'verbose=true',
        'upstreamProxy.url=http://proxy.corp:8080',
        'upstreamProxy.auth=negotiate',
        'upstreamProxy.spn=HTTP@proxy.corp',
        `llmHosts=${hostsPath}`,
        `rules=@${rulesPath}`,
      ]);

      expect(res.updatedKeys).toEqual([
        'dataDir',
        'proxyPort',
        'verbose',
        'upstreamProxy.url',
        'upstreamProxy.auth',
        'upstreamProxy.spn',
        'llmHosts',
        'rules',
      ]);

      const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      expect(saved.host).toBe('127.0.0.1'); // preserved
      expect(saved.dataDir).toBe('/etc/heimdall');
      expect(saved.proxyPort).toBe(9090);
      expect(saved.verbose).toBe(true);
      expect(saved.upstreamProxy).toEqual({
        url: 'http://proxy.corp:8080',
        auth: 'negotiate',
        spn: 'HTTP@proxy.corp',
      });
      // Replace semantics: old.example.com is gone
      expect(saved.llmHosts).toEqual(['api.openai.com', 'api.anthropic.com']);
      expect(saved.rules).toEqual([{ match: 'telemetry.example.com', status: 200, body: { ok: true } }]);

      // Clear nullable keys
      applyConfigAssignments(configPath, ['dataDir=null', 'upstreamProxy=null']);
      const cleared = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      expect(cleared.dataDir).toBeNull();
      expect(cleared.upstreamProxy).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects unknown keys, invalid types, and bad JSON files without modifying config.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-cfg-err-'));
    try {
      const configPath = path.join(dir, 'config.json');
      const original = JSON.stringify({ proxyPort: 8787 }, null, 2) + '\n';
      fs.writeFileSync(configPath, original);

      expect(() => applyConfigAssignments(configPath, ['datDir=/tmp'])).toThrow(/Unknown config key/i);
      expect(() => applyConfigAssignments(configPath, ['proxyPort=abc'])).toThrow(/positive integer/i);
      expect(() => applyConfigAssignments(configPath, ['upstreamProxy.auth=kerb'])).toThrow(/none, basic, negotiate, auto/i);
      expect(() => applyConfigAssignments(configPath, ['llmHosts=@/nonexistent/file.json'])).toThrow(/not found/i);

      expect(fs.readFileSync(configPath, 'utf8')).toBe(original);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('looks up top-level and nested dotted keys safely with getConfigValueByPath', () => {
    const obj = {
      proxyPort: 8787,
      dataDir: null,
      upstreamProxy: {
        url: 'http://proxy.corp:8080',
        auth: 'negotiate',
      },
    };
    expect(getConfigValueByPath(obj, 'proxyPort')).toEqual({ found: true, value: 8787 });
    expect(getConfigValueByPath(obj, 'dataDir')).toEqual({ found: true, value: null });
    expect(getConfigValueByPath(obj, 'upstreamProxy.auth')).toEqual({ found: true, value: 'negotiate' });
    expect(getConfigValueByPath(obj, 'upstreamProxy.missing')).toEqual({ found: false, value: undefined });
    expect(getConfigValueByPath(obj, '__proto__')).toEqual({ found: false, value: undefined });
  });
});
