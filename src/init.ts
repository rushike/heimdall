import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LLM_HOSTS,
  ensureConfigFiles,
  getConfigDir,
  getDefaultDataDir,
  writeJsonAtomic,
  type MockRule,
  type RawConfigFile,
  type UpstreamAuthMode,
  type UpstreamProxyConfig,
} from './config.js';
import { getDaemonStatus, startDaemonProcess, stopDaemon } from './daemon.js';
import { HeimdallDB } from './db/sqlite.js';
import { installUserService } from './service.js';
import { ensureRootCA } from './tls/ca.js';

export interface InitOptions {
  configDir?: string;
  config?: string;
  dataDir?: string;
  host?: string;
  port?: string | number;
  uiPort?: string | number;
  captureBodies?: boolean;
  verbose?: boolean;
  upstream?: string;
  auth?: UpstreamAuthMode;
  spn?: string;
  tokenCommand?: string;
  bypass?: string;
  extraCa?: string;
  includeMacosKeychain?: boolean;
  useSystemCa?: boolean;
  llmHosts?: string;
  rules?: string;
  trust?: boolean;
  service?: boolean;
  start?: boolean;
  skipChecks?: boolean;
  yes?: boolean;
  scriptPath?: string;
}

export interface InitResult {
  configDir: string;
  configPath: string;
  dataDir: string;
  caCertPath: string | null;
  caBundlePath: string | null;
  checks: {
    sqlite: 'ok' | 'skipped' | 'failed';
    kerberos: 'ok' | 'skipped' | 'warn';
  };
  serviceFilePath: string | null;
  startedPid: number | null;
  config: RawConfigFile;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VALID_AUTH_MODES: UpstreamAuthMode[] = ['none', 'auto', 'negotiate', 'basic'];

function readExistingConfig(configPath: string): RawConfigFile {
  try {
    if (!fs.existsSync(configPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as RawConfigFile)
      : {};
  } catch {
    return {};
  }
}

function parseCsvList(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function loadJsonFile<T>(filePath: string): T {
  const cleaned = filePath.startsWith('@') ? filePath.slice(1) : filePath;
  const resolved = path.resolve(process.cwd(), cleaned);
  if (!fs.existsSync(resolved)) {
    throw new Error(`JSON file not found: ${resolved}`);
  }
  return JSON.parse(fs.readFileSync(resolved, 'utf8')) as T;
}

function parsePort(raw: string | number | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Invalid port: ${raw} (expected integer 1-65535)`);
  }
  return n;
}

function supportsUseSystemCaFlag(): boolean {
  const [majorStr, minorStr] = process.versions.node.split('.');
  const major = Number(majorStr);
  const minor = Number(minorStr);
  if (!Number.isFinite(major)) return false;
  return major > 22 || (major === 22 && minor >= 15);
}

function getDefaultSpn(proxyUrl: string): string {
  try {
    const parsed = new URL(proxyUrl);
    return `HTTP@${parsed.hostname}`;
  } catch {
    return '';
  }
}

function resolveKerberosHelperPath(): string {
  return path.resolve(__dirname, '..', 'scripts', 'kerberos-token.mjs');
}

function runKerberosCheck(spn: string, tokenCommand?: string | null): { ok: boolean; detail: string } {
  if (!spn) {
    return { ok: false, detail: 'No SPN configured for Kerberos check.' };
  }
  if (tokenCommand) {
    const res = spawnSync(tokenCommand, [spn, ''], {
      encoding: 'utf8',
      timeout: 10000,
      shell: true,
    });
    if (res.status === 0 && res.stdout?.trim()) {
      return { ok: true, detail: `tokenCommand returned token for ${spn}` };
    }
    return {
      ok: false,
      detail: (res.stderr || res.error?.message || 'tokenCommand returned empty output').trim(),
    };
  }

  const helper = resolveKerberosHelperPath();
  if (!fs.existsSync(helper)) {
    return { ok: false, detail: `Kerberos helper not found at ${helper}` };
  }
  const res = spawnSync(process.execPath, [helper, spn], {
    encoding: 'utf8',
    timeout: 10000,
  });
  if (res.status === 0 && res.stdout?.trim()) {
    return { ok: true, detail: `SPNEGO token generated for ${spn}` };
  }
  return {
    ok: false,
    detail: (res.stderr || res.error?.message || 'No token returned').trim(),
  };
}

export async function runInitWizard(opts: InitOptions = {}): Promise<InitResult> {
  const interactive = !opts.yes && Boolean(input.isTTY && output.isTTY);
  const rl = interactive ? readline.createInterface({ input, output }) : null;

  const askText = async (label: string, defaultValue: string): Promise<string> => {
    if (!rl) return defaultValue;
    const suffix = defaultValue ? ` [${defaultValue}]` : '';
    const answer = (await rl.question(`${label}${suffix}: `)).trim();
    return answer === '' ? defaultValue : answer;
  };

  const askBool = async (label: string, defaultValue: boolean): Promise<boolean> => {
    if (!rl) return defaultValue;
    const hint = defaultValue ? 'Y/n' : 'y/N';
    const answer = (await rl.question(`${label} [${hint}]: `)).trim().toLowerCase();
    if (!answer) return defaultValue;
    return answer === 'y' || answer === 'yes' || answer === 'true' || answer === '1';
  };

  const askChoice = async <T extends string>(
    label: string,
    choices: T[],
    defaultValue: T,
  ): Promise<T> => {
    if (!rl) return defaultValue;
    while (true) {
      const answer = (await rl.question(`${label} (${choices.join('|')}) [${defaultValue}]: `))
        .trim()
        .toLowerCase();
      if (!answer) return defaultValue;
      if (choices.includes(answer as T)) return answer as T;
      console.log(`Please enter one of: ${choices.join(', ')}`);
    }
  };

  try {
    if (interactive) {
      console.log('Heimdall interactive setup (press Enter to keep default/current value)\n');
    }

    // 0. Config directory (prompted first when --config is not explicitly set)
    const defaultConfigDir = getConfigDir();
    let configDir = opts.configDir
      ? path.resolve(opts.configDir)
      : opts.config
        ? path.dirname(path.resolve(opts.config))
        : path.resolve(await askText('Config directory (config.json, config.default.json)', defaultConfigDir));

    const configPath = opts.config
      ? path.resolve(opts.config)
      : path.join(configDir, 'config.json');

    // Sync config.default.json into the chosen configDir without overwriting config.json
    const prevEnvConfigDir = process.env.HEIMDALL_CONFIG_DIR;
    process.env.HEIMDALL_CONFIG_DIR = configDir;
    try {
      ensureConfigFiles();
    } catch {
      // Proceed cleanly even if bundled default isn't accessible
    } finally {
      if (prevEnvConfigDir === undefined) delete process.env.HEIMDALL_CONFIG_DIR;
      else process.env.HEIMDALL_CONFIG_DIR = prevEnvConfigDir;
    }

    const existing = readExistingConfig(configPath);

    // 1. Core paths & network
    const defaultDataDir = existing.dataDir || process.env.HEIMDALL_DATA_DIR || getDefaultDataDir();
    const dataDir = opts.dataDir
      ? path.resolve(opts.dataDir)
      : path.resolve(await askText('Data directory (proxy.db, packs, Root CA)', defaultDataDir));

    const host = opts.host ?? (await askText('Bind host', existing.host || '127.0.0.1'));
    const proxyPort = parsePort(
      opts.port ?? (await askText('Proxy port', String(existing.proxyPort ?? 8787))),
      8787,
    );
    const uiPort = parsePort(
      opts.uiPort ?? (await askText('Dashboard UI port', String(existing.uiPort ?? 8788))),
      8788,
    );

    // 2. Capture & logging
    const captureBodies =
      opts.captureBodies ?? (await askBool('Capture raw request/response bodies', existing.captureBodies ?? true));
    const verbose =
      opts.verbose ?? (await askBool('Enable verbose logging by default', existing.verbose ?? false));

    // 3. Upstream corporate proxy
    const existingUpstream = existing.upstreamProxy ?? null;
    const defaultEnableUpstream = Boolean(opts.upstream || existingUpstream?.url);
    const enableUpstream =
      opts.upstream !== undefined
        ? Boolean(opts.upstream)
        : await askBool('Configure upstream corporate proxy', defaultEnableUpstream);

    let upstreamProxy: UpstreamProxyConfig | null = null;
    let extraCaPath: string | null = opts.extraCa ? path.resolve(opts.extraCa) : (existingUpstream?.caFile ?? null);

    if (enableUpstream) {
      const url = (opts.upstream ?? (await askText('Upstream proxy URL', existingUpstream?.url || '')))
        .trim();
      if (!url) {
        throw new Error('Upstream proxy URL cannot be empty when enabled.');
      }

      const defaultAuth: UpstreamAuthMode =
        opts.auth ?? existingUpstream?.auth ?? 'none';
      const auth =
        opts.auth ?? (await askChoice('Upstream auth mode', VALID_AUTH_MODES, defaultAuth));

      let spn: string | null = opts.spn ?? existingUpstream?.spn ?? null;
      let tokenCommand: string | null = opts.tokenCommand ?? existingUpstream?.tokenCommand ?? null;
      let username: string | null = existingUpstream?.username ?? null;
      const password: string | null = existingUpstream?.password ?? null;

      if (auth === 'negotiate') {
        const defaultSpn = spn || getDefaultSpn(url);
        spn = opts.spn ?? ((await askText('Kerberos SPN', defaultSpn)).trim() || null);
        tokenCommand =
          opts.tokenCommand ??
          ((await askText('Custom tokenCommand (optional; blank uses built-in helper)', tokenCommand || '')).trim() ||
            null);
      } else if (auth === 'basic') {
        username = (await askText('Basic auth username (optional)', username || '')).trim() || null;
        if (interactive) {
          console.log(
            '  Tip: Set HEIMDALL_UPSTREAM_PASS in your environment instead of storing a plaintext password in config.json.',
          );
        }
      }

      const defaultBypass = (existingUpstream?.bypass ?? ['127.0.0.1', 'localhost']).join(',');
      const bypassRaw = opts.bypass ?? (await askText('Upstream bypass hosts (comma-separated)', defaultBypass));
      const bypass = parseCsvList(bypassRaw);

      const useSystemCa =
        opts.useSystemCa ??
        (await askBool(
          'Pass --use-system-ca when starting daemon (Node >= 22.15 / 24+)',
          existingUpstream?.useSystemCa ?? false,
        ));

      if (!opts.extraCa && interactive) {
        const caAnswer = (
          await askText(
            'Custom CA cert / corporate bundle path to trust & merge (optional)',
            extraCaPath || '',
          )
        ).trim();
        extraCaPath = caAnswer ? path.resolve(caAnswer) : null;
      }

      upstreamProxy = {
        url,
        auth,
        spn,
        tokenCommand,
        username,
        password,
        bypass: bypass.length > 0 ? bypass : undefined,
        caFile: extraCaPath,
        useSystemCa,
      };
    }

    // 4. LLM hosts & rules
    let llmHosts: string[] =
      Array.isArray(existing.llmHosts) && existing.llmHosts.length > 0
        ? existing.llmHosts
        : [...DEFAULT_LLM_HOSTS];

    if (opts.llmHosts) {
      if (opts.llmHosts.startsWith('@') || opts.llmHosts.endsWith('.json')) {
        const loaded = loadJsonFile<unknown>(opts.llmHosts);
        if (!Array.isArray(loaded) || !loaded.every((x) => typeof x === 'string')) {
          throw new Error(`Expected JSON array of strings in ${opts.llmHosts}`);
        }
        llmHosts = loaded;
      } else {
        llmHosts = Array.from(new Set([...llmHosts, ...parseCsvList(opts.llmHosts)]));
      }
    } else if (interactive) {
      const extraHostsRaw = (
        await askText('Additional llmHosts to append (comma-separated, optional)', '')
      ).trim();
      if (extraHostsRaw) {
        llmHosts = Array.from(new Set([...llmHosts, ...parseCsvList(extraHostsRaw)]));
      }
    }

    let rules: MockRule[] = Array.isArray(existing.rules) ? existing.rules : [];
    if (opts.rules) {
      const loaded = loadJsonFile<unknown>(opts.rules);
      if (!Array.isArray(loaded)) {
        throw new Error(`Expected JSON array of rules in ${opts.rules}`);
      }
      rules = loaded as MockRule[];
    } else if (interactive) {
      const rulesFileRaw = (
        await askText('Rules JSON file path to import (optional; blank keeps existing)', '')
      ).trim();
      if (rulesFileRaw) {
        const loaded = loadJsonFile<unknown>(rulesFileRaw);
        if (!Array.isArray(loaded)) {
          throw new Error(`Expected JSON array of rules in ${rulesFileRaw}`);
        }
        rules = loaded as MockRule[];
      }
    }

    // Save config.json atomically
    const nextConfig: RawConfigFile = {
      ...existing,
      host,
      dataDir,
      proxyPort,
      uiPort,
      captureBodies,
      verbose,
      llmHosts,
      upstreamProxy,
      rules,
    };
    writeJsonAtomic(configPath, nextConfig);

    // 5. Post-config actions
    let caCertPath: string | null = null;
    let caBundlePath: string | null = null;

    // Allow specifying a custom CA cert path in post-config actions even without upstreamProxy
    if (!enableUpstream && !opts.extraCa && interactive) {
      const caAnswer = (
        await askText(
          'Optional extra CA cert / bundle path to merge into ca-bundle.pem',
          extraCaPath || '',
        )
      ).trim();
      extraCaPath = caAnswer ? path.resolve(caAnswer) : null;
    }

    if (extraCaPath && !fs.existsSync(extraCaPath)) {
      throw new Error(`Extra CA certificate file not found: ${extraCaPath}`);
    }

    const includeSystemKeychain =
      opts.includeMacosKeychain ??
      (process.platform === 'darwin'
        ? await askBool('Merge macOS System Keychain CAs into ca-bundle.pem', false)
        : false);

    const doGenerateCa = await askBool('Generate/refresh Root CA & ca-bundle.pem', true);
    if (doGenerateCa) {
      const ca = ensureRootCA(dataDir, { extraCaPath, includeSystemKeychain });
      caCertPath = ca.certPath;
      caBundlePath = ca.bundlePath;
    }

    const shouldTrust =
      opts.trust ??
      (process.platform === 'darwin' && caCertPath
        ? await askBool(
            'Trust Heimdall Root CA in macOS login keychain (optional if using NODE_EXTRA_CA_CERTS)',
            false,
          )
        : false);

    if (shouldTrust && caCertPath) {
      if (process.platform !== 'darwin') {
        console.warn('Warning: --trust is only supported automatically on macOS. Use ca-cert.pem / ca-bundle.pem on this OS.');
      } else {
        const loginKeychain = path.join(os.homedir(), 'Library/Keychains/login.keychain-db');
        execFileSync(
          'security',
          ['add-trusted-cert', '-d', '-r', 'trustRoot', '-k', loginKeychain, caCertPath],
          { stdio: 'inherit' },
        );
      }
    }

    const checks: InitResult['checks'] = {
      sqlite: 'skipped',
      kerberos: 'skipped',
    };

    const doChecks = opts.skipChecks ? false : await askBool('Run quick self-checks (SQLite, Kerberos)', true);
    if (doChecks) {
      try {
        const dbPath = path.join(dataDir, 'proxy.db');
        const db = new HeimdallDB(dbPath);
        db.close();
        checks.sqlite = 'ok';
        console.log(`  [OK] SQLite ready at ${dbPath}`);
      } catch (err) {
        checks.sqlite = 'failed';
        console.error(
          `  [ERR] SQLite check failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (upstreamProxy?.auth === 'negotiate' && (upstreamProxy.spn || upstreamProxy.url)) {
        const spnToTest = upstreamProxy.spn || getDefaultSpn(upstreamProxy.url!);
        const krb = runKerberosCheck(spnToTest, upstreamProxy.tokenCommand);
        if (krb.ok) {
          checks.kerberos = 'ok';
          console.log(`  [OK] Kerberos: ${krb.detail}`);
        } else {
          checks.kerberos = 'warn';
          console.warn(`  [WARN] Kerberos check failed (continuing): ${krb.detail}`);
        }
      }
    }

    let serviceFilePath: string | null = null;
    const shouldInstallService =
      opts.service ??
      ((process.platform === 'darwin' || process.platform === 'linux') && opts.scriptPath
        ? await askBool('Install as user-level auto-start service (launchd / systemd)', false)
        : false);

    if (shouldInstallService && opts.scriptPath) {
      const nodeArgs: string[] = [];
      if (upstreamProxy?.useSystemCa && supportsUseSystemCaFlag()) {
        nodeArgs.push('--use-system-ca');
      }
      const svc = installUserService({
        scriptPath: opts.scriptPath,
        configPath,
        dataDir,
        nodeArgs,
      });
      serviceFilePath = svc.filePath;
      console.log(`  [OK] Installed ${svc.platform} service: ${svc.filePath}`);
    }

    let startedPid: number | null = null;
    const shouldStart =
      serviceFilePath !== null
        ? false
        : (opts.start ?? (await askBool('Start (or restart) Heimdall daemon now', false)));
    if (shouldStart && opts.scriptPath) {
      const existingStatus = getDaemonStatus(dataDir);
      if (existingStatus.running) {
        await stopDaemon(dataDir);
      }
      const nodeArgs: string[] = [];
      if (upstreamProxy?.useSystemCa && supportsUseSystemCaFlag()) {
        nodeArgs.push('--use-system-ca');
      }
      const started = await startDaemonProcess({
        dataDir,
        scriptPath: opts.scriptPath,
        args: ['start', '--config', configPath],
        nodeArgs,
      });
      startedPid = started.pid;
    }

    console.log('');
    console.log(`Config directory:       ${configDir}`);
    console.log(`Config saved:           ${configPath}`);
    if (configDir !== path.resolve(os.homedir(), '.heimdall')) {
      console.log(`  Tip: export HEIMDALL_CONFIG_DIR="${configDir}"`);
    }
    console.log(`Data directory:         ${dataDir}`);
    if (caCertPath) console.log(`Root CA cert:           ${caCertPath}`);
    if (caBundlePath) console.log(`Merged CA bundle:       ${caBundlePath}`);
    if (extraCaPath) console.log(`Extra CA merged:        ${extraCaPath}`);
    console.log(`Dashboard URL:          http://${host}:${uiPort}`);
    if (serviceFilePath) {
      console.log(`User service:           ${serviceFilePath}`);
    } else if (startedPid !== null) {
      console.log(`Daemon status:          running (PID ${startedPid})`);
    } else {
      console.log(`Start daemon:           npm exec heimdall -- start -d --config "${configPath}"`);
    }
    console.log(`Shell env exports:      eval "$(npm exec heimdall -- env)"`);

    return {
      configDir,
      configPath,
      dataDir,
      caCertPath,
      caBundlePath,
      checks,
      serviceFilePath,
      startedPid,
      config: nextConfig,
    };
  } finally {
    rl?.close();
  }
}
