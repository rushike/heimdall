import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ProxyConfig {
  proxyPort: number;
  uiPort: number;
  host: string;
  dataDir: string;
  captureBodies: boolean;
  cdcThresholdBytes: number;
  responseCdcThresholdBytes: number;
  maxInspectBytes: number;
  llmHosts: string[];
  verbose?: boolean;
}

export const DEFAULT_LLM_HOSTS: string[] = [
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  '*-aiplatform.googleapis.com',
  'cloudcode-pa.googleapis.com',
  '*-cloudcode-pa.googleapis.com',
  'openrouter.ai',
  'api.githubcopilot.com',
  '*.githubcopilot.com',
  'copilot-proxy.githubusercontent.com',
  'api.groq.com',
  'api.together.xyz',
  'api.mistral.ai',
  'api.deepseek.com',
];

export const DEFAULT_MAX_INSPECT_BYTES = 50 * 1024 * 1024;
export const DEFAULT_CDC_THRESHOLD_BYTES = 16 * 1024;

export function getDefaultDataDir(): string {
  if (process.env.HEIMDALL_DATA_DIR) {
    return process.env.HEIMDALL_DATA_DIR;
  }
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'heimdall');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'heimdall');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'heimdall');
}

export function loadConfig(overrides: Partial<ProxyConfig> = {}): ProxyConfig {
  const dataDir = overrides.dataDir || getDefaultDataDir();
  const configPath = path.join(dataDir, 'config.json');

  let fileConfig: Partial<ProxyConfig> = {};
  try {
    if (fs.existsSync(configPath)) {
      fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Partial<ProxyConfig>;
    }
  } catch {
    // Ignore malformed config.json and fall back to defaults
  }

  const envCapture = process.env.CAPTURE_BODIES;
  const captureBodies =
    overrides.captureBodies ??
    (envCapture !== undefined ? envCapture === 'true' || envCapture === '1' : undefined) ??
    fileConfig.captureBodies ??
    true;

  const parsePositiveInt = (val: string | undefined): number | undefined => {
    if (val === undefined) return undefined;
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
  };

  const cdcThresholdBytes =
    overrides.cdcThresholdBytes ??
    parsePositiveInt(process.env.CDC_THRESHOLD_BYTES) ??
    fileConfig.cdcThresholdBytes ??
    DEFAULT_CDC_THRESHOLD_BYTES;

  const responseCdcThresholdBytes =
    overrides.responseCdcThresholdBytes ??
    parsePositiveInt(process.env.RESPONSE_CDC_THRESHOLD_BYTES) ??
    fileConfig.responseCdcThresholdBytes ??
    cdcThresholdBytes;

  const extraHosts = (process.env.LLM_HOSTS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const mergedHosts = Array.from(
    new Set([
      ...(fileConfig.llmHosts ?? DEFAULT_LLM_HOSTS),
      ...(overrides.llmHosts ?? []),
      ...extraHosts,
    ]),
  );

  return {
    proxyPort:
      overrides.proxyPort ??
      (process.env.HEIMDALL_PORT ? Number(process.env.HEIMDALL_PORT) : undefined) ??
      fileConfig.proxyPort ??
      8787,
    uiPort:
      overrides.uiPort ??
      (process.env.HEIMDALL_UI_PORT ? Number(process.env.HEIMDALL_UI_PORT) : undefined) ??
      fileConfig.uiPort ??
      8788,
    host: overrides.host ?? process.env.HEIMDALL_HOST ?? fileConfig.host ?? '127.0.0.1',
    dataDir,
    captureBodies,
    cdcThresholdBytes,
    responseCdcThresholdBytes,
    maxInspectBytes: overrides.maxInspectBytes ?? fileConfig.maxInspectBytes ?? DEFAULT_MAX_INSPECT_BYTES,
    llmHosts: mergedHosts,
    verbose: overrides.verbose ?? fileConfig.verbose ?? false,
  };
}

/**
 * Matches a hostname against an allowlist pattern (exact or wildcard `*.domain` / `*-suffix.domain`).
 */
export function matchHostPattern(hostname: string, pattern: string): boolean {
  const host = hostname.toLowerCase();
  const pat = pattern.toLowerCase().trim();
  if (!pat) return false;
  if (pat === host) return true;
  if (pat.startsWith('*.')) {
    const suffix = pat.slice(1); // '.githubcopilot.com'
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  if (pat.includes('*')) {
    const escaped = pat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^.]+');
    return new RegExp(`^${escaped}$`).test(host);
  }
  return false;
}

export function isLlmHost(hostname: string, llmHosts: string[]): boolean {
  return llmHosts.some((pattern) => matchHostPattern(hostname, pattern));
}
