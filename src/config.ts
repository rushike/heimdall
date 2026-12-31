import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type UpstreamAuthMode = 'none' | 'basic' | 'negotiate' | 'auto';

export type UpstreamProxyTarget =
  | 'direct'
  | 'default'
  | string
  | UpstreamProxyConfig;

export interface UpstreamRouteRule {
  /** Exact host, wildcard host (`*.example.com`), or URL prefix/glob (`https://api.openai.com/v1/*`) */
  match: string;
  /** Optional HTTP method filter (e.g. "GET", "POST"). Matches all if omitted. */
  method?: string;
  /** Target upstream: "direct", "default", a proxy URL string, or an UpstreamProxyConfig object. */
  proxy: UpstreamProxyTarget;
  /** Force/disable TLS MITM for non-LLM HTTPS hosts (auto-enabled for URL/method rules unless false). */
  mitm?: boolean;
  /** Default: true */
  enabled?: boolean;
}

export interface UpstreamProxyConfig {
  /** e.g. "http://proxy.corp.local:8080" (optional if only `routes` are configured) */
  url?: string;
  /** Default: 'auto' if credentials provided, else 'none' */
  auth?: UpstreamAuthMode;
  /** Optional Kerberos SPN override (default: `HTTP@<proxyHost>`) */
  spn?: string | null;
  /**
   * Optional command that outputs a base64 SPNEGO Negotiate token to stdout.
   * Called with args `[spn, challengeBase64]`. Defaults to `scripts/kerberos-token.mjs`.
   */
  tokenCommand?: string | null;
  /** Optional Basic auth username */
  username?: string | null;
  /** Optional Basic auth password */
  password?: string | null;
  /** Hostname patterns that bypass the upstream proxy (e.g. "127.0.0.1", "localhost", "*.internal") */
  bypass?: string[];
  /** Per-host / exact-URL / method routing rules evaluated before `bypass` and default `url`. */
  routes?: UpstreamRouteRule[];
  /** Optional path to a corporate CA certificate or PEM bundle to trust & merge into ca-bundle.pem */
  caFile?: string | null;
  /** Optional: pass --use-system-ca when spawning the daemon (Node >= 22.15 / 24+) */
  useSystemCa?: boolean;
}

export interface MockRule {
  /** Exact host, wildcard host (`*.example.com`), or URL prefix/glob (`https://api.openai.com/v1/*`) */
  match: string;
  /** Optional HTTP method filter (e.g. "GET", "POST"). Matches all if omitted. */
  method?: string;
  /** HTTP status code to return (e.g. 200, 403, 204). */
  status: number;
  /** Optional response headers. Auto-infers `content-type` if omitted. */
  headers?: Record<string, string>;
  /** Response body: string or JSON value (object/array auto-stringified). */
  body?: string | Record<string, unknown> | unknown[];
  /** Default: true */
  enabled?: boolean;
  /**
   * Override for host-only HTTPS rules on non-LLM hosts:
   * - true: MITM the host so clients receive full HTTP status/headers/body over TLS
   * - false: reject directly at CONNECT time without TLS MITM
   * Default (omitted): auto-MITM when `body` is defined, else reject at CONNECT.
   */
  mitm?: boolean;
}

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
  upstreamProxy?: UpstreamProxyConfig | null;
  rules?: MockRule[];
}

export interface RawConfigFile extends Partial<Omit<ProxyConfig, 'dataDir'>> {
  dataDir?: string | null;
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function getBundledDefaultConfigPath(): string {
  // Works from both src/config.ts and dist/config.js
  return path.resolve(__dirname, '..', 'config.default.json');
}

export function getConfigDir(): string {
  return process.env.HEIMDALL_CONFIG_DIR || path.join(os.homedir(), '.heimdall');
}

export function getDefaultConfigPath(): string {
  return process.env.HEIMDALL_CONFIG || path.join(getConfigDir(), 'config.json');
}

export function getDefaultDataDir(): string {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'heimdall');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'heimdall');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'heimdall');
}

export interface EnsureConfigResult {
  configDir: string;
  defaultPath: string;
  configPath: string;
  createdConfig: boolean;
}

/**
 * Ensures `~/.heimdall/config.default.json` is up to date and creates
 * `~/.heimdall/config.json` once if it does not already exist.
 * Never overwrites an existing user `config.json`.
 */
export function ensureConfigFiles(configDir = getConfigDir()): EnsureConfigResult {
  const bundledPath = getBundledDefaultConfigPath();
  const defaultPath = path.join(configDir, 'config.default.json');
  const configPath = path.join(configDir, 'config.json');

  fs.mkdirSync(configDir, { recursive: true });

  if (fs.existsSync(bundledPath)) {
    fs.copyFileSync(bundledPath, defaultPath);
  }

  let createdConfig = false;
  if (!fs.existsSync(configPath) && fs.existsSync(bundledPath)) {
    fs.copyFileSync(bundledPath, configPath);
    createdConfig = true;
  }

  return { configDir, defaultPath, configPath, createdConfig };
}

function readJsonFile<T>(filePath: string, warnOnError = false): T | null {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
    }
  } catch (err) {
    if (warnOnError) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[heimdall] Warning: Failed to parse JSON file ${filePath}: ${msg}`);
    }
  }
  return null;
}

function parsePositiveInt(val: string | undefined): number | undefined {
  if (val === undefined) return undefined;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function parseBoolean(val: string | undefined): boolean | undefined {
  if (val === undefined) return undefined;
  const normalized = val.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return undefined;
}

function parseAuthMode(val: string | undefined): UpstreamAuthMode | undefined {
  if (!val) return undefined;
  const lower = val.trim().toLowerCase();
  if (lower === 'none' || lower === 'basic' || lower === 'negotiate' || lower === 'auto') {
    return lower;
  }
  return undefined;
}

function parseCsv(val: string | undefined): string[] {
  if (!val) return [];
  return val
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface LoadConfigOptions {
  configPath?: string;
  rulesFile?: string;
}

/**
 * Loads effective Heimdall configuration.
 * Precedence (highest -> lowest):
 *   1. Explicit `overrides` (CLI flags / programmatic)
 *   2. `HEIMDALL_*` environment variables
 *   3. `~/.heimdall/config.json` (or `--config` / `HEIMDALL_CONFIG`)
 *   4. Bundled `config.default.json`
 */
export function loadConfig(
  overrides: Partial<ProxyConfig> = {},
  options: LoadConfigOptions = {},
): ProxyConfig {
  const explicitConfigPath = options.configPath || process.env.HEIMDALL_CONFIG;
  if (!explicitConfigPath) {
    try {
      ensureConfigFiles();
    } catch {
      // Non-fatal: continue with bundled defaults if config dir isn't writable
    }
  }

  const bundledDefaults = readJsonFile<RawConfigFile>(getBundledDefaultConfigPath()) ?? {};
  const configPath = explicitConfigPath || path.join(getConfigDir(), 'config.json');
  const fileConfig = readJsonFile<RawConfigFile>(configPath, true) ?? {};

  const dataDir =
    overrides.dataDir ||
    process.env.HEIMDALL_DATA_DIR ||
    fileConfig.dataDir ||
    bundledDefaults.dataDir ||
    getDefaultDataDir();

  const captureBodies =
    overrides.captureBodies ??
    parseBoolean(process.env.HEIMDALL_CAPTURE_BODIES) ??
    fileConfig.captureBodies ??
    bundledDefaults.captureBodies ??
    true;

  const cdcThresholdBytes =
    overrides.cdcThresholdBytes ??
    parsePositiveInt(process.env.HEIMDALL_CDC_THRESHOLD_BYTES) ??
    fileConfig.cdcThresholdBytes ??
    bundledDefaults.cdcThresholdBytes ??
    DEFAULT_CDC_THRESHOLD_BYTES;

  const responseCdcThresholdBytes =
    overrides.responseCdcThresholdBytes ??
    parsePositiveInt(process.env.HEIMDALL_RESPONSE_CDC_THRESHOLD_BYTES) ??
    fileConfig.responseCdcThresholdBytes ??
    bundledDefaults.responseCdcThresholdBytes ??
    cdcThresholdBytes;

  const maxInspectBytes =
    overrides.maxInspectBytes ??
    parsePositiveInt(process.env.HEIMDALL_MAX_INSPECT_BYTES) ??
    fileConfig.maxInspectBytes ??
    bundledDefaults.maxInspectBytes ??
    DEFAULT_MAX_INSPECT_BYTES;

  const verbose =
    overrides.verbose ??
    parseBoolean(process.env.HEIMDALL_VERBOSE) ??
    fileConfig.verbose ??
    bundledDefaults.verbose ??
    false;

  const extraHosts = parseCsv(process.env.HEIMDALL_LLM_HOSTS);
  const mergedHosts = Array.from(
    new Set([
      ...(fileConfig.llmHosts ?? bundledDefaults.llmHosts ?? DEFAULT_LLM_HOSTS),
      ...(overrides.llmHosts ?? []),
      ...extraHosts,
    ]),
  );

  // Merge upstreamProxy config
  const baseUpstream = overrides.upstreamProxy !== undefined
    ? overrides.upstreamProxy
    : (fileConfig.upstreamProxy ?? bundledDefaults.upstreamProxy ?? null);
  const envUpstreamUrl = process.env.HEIMDALL_UPSTREAM_PROXY?.trim();
  const envUpstreamAuth = parseAuthMode(process.env.HEIMDALL_UPSTREAM_AUTH);
  const envUpstreamSpn = process.env.HEIMDALL_UPSTREAM_SPN?.trim();
  const envUpstreamTokenCmd = process.env.HEIMDALL_UPSTREAM_TOKEN_CMD?.trim();
  const envUpstreamUser = process.env.HEIMDALL_UPSTREAM_USER;
  const envUpstreamPass = process.env.HEIMDALL_UPSTREAM_PASS;
  const envUpstreamCaFile = process.env.HEIMDALL_UPSTREAM_CA_FILE?.trim();
  const envUpstreamUseSystemCa = parseBoolean(process.env.HEIMDALL_UPSTREAM_USE_SYSTEM_CA);
  const envNoProxy = parseCsv(process.env.HEIMDALL_NO_PROXY);

  let upstreamProxy: UpstreamProxyConfig | null = null;
  const resolvedUrl = envUpstreamUrl || baseUpstream?.url || '';
  const baseRoutes = Array.isArray(baseUpstream?.routes) ? baseUpstream.routes : [];
  if (resolvedUrl || baseRoutes.length > 0) {
    const mergedBypass = Array.from(
      new Set([
        ...(baseUpstream?.bypass ?? []),
        ...envNoProxy,
      ]),
    );
    upstreamProxy = {
      ...(resolvedUrl ? { url: resolvedUrl } : {}),
      auth: envUpstreamAuth ?? baseUpstream?.auth ?? undefined,
      spn: envUpstreamSpn ?? baseUpstream?.spn ?? null,
      tokenCommand: envUpstreamTokenCmd ?? baseUpstream?.tokenCommand ?? null,
      username: envUpstreamUser ?? baseUpstream?.username ?? null,
      password: envUpstreamPass ?? baseUpstream?.password ?? null,
      bypass: mergedBypass.length > 0 ? mergedBypass : undefined,
      ...(baseRoutes.length > 0 ? { routes: baseRoutes } : {}),
      caFile: envUpstreamCaFile ?? baseUpstream?.caFile ?? null,
      useSystemCa: envUpstreamUseSystemCa ?? baseUpstream?.useSystemCa ?? false,
    };
  }

  // Load rules (CLI --rules-file / HEIMDALL_RULES_FILE overrides config.json rules if provided)
  const rulesFilePath = options.rulesFile || process.env.HEIMDALL_RULES_FILE;
  let rules: MockRule[] = [];
  if (overrides.rules !== undefined) {
    rules = overrides.rules;
  } else if (rulesFilePath) {
    const loaded = readJsonFile<MockRule[]>(rulesFilePath, true);
    rules = Array.isArray(loaded) ? loaded : [];
  } else {
    rules = fileConfig.rules ?? bundledDefaults.rules ?? [];
  }

  return {
    proxyPort:
      overrides.proxyPort ??
      parsePositiveInt(process.env.HEIMDALL_PORT) ??
      fileConfig.proxyPort ??
      bundledDefaults.proxyPort ??
      8787,
    uiPort:
      overrides.uiPort ??
      parsePositiveInt(process.env.HEIMDALL_UI_PORT) ??
      fileConfig.uiPort ??
      bundledDefaults.uiPort ??
      8788,
    host:
      overrides.host ??
      process.env.HEIMDALL_HOST ??
      fileConfig.host ??
      bundledDefaults.host ??
      '127.0.0.1',
    dataDir,
    captureBodies,
    cdcThresholdBytes,
    responseCdcThresholdBytes,
    maxInspectBytes,
    llmHosts: mergedHosts,
    verbose,
    upstreamProxy,
    rules,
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

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface ConfigLookupResult {
  found: boolean;
  value: unknown;
}

/**
 * Safely looks up a dotted key path (e.g. `upstreamProxy.auth`) on a config object.
 * Distinguishes explicit `null` values (`found: true, value: null`) from missing keys.
 */
export function getConfigValueByPath(
  obj: unknown,
  dottedKey: string,
): ConfigLookupResult {
  const parts = dottedKey.split('.');
  if (parts.length === 0 || parts.some((p) => !p || FORBIDDEN_PATH_KEYS.has(p))) {
    return { found: false, value: undefined };
  }

  let current: unknown = obj;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return { found: false, value: undefined };
    }
    if (!(part in current)) {
      return { found: false, value: undefined };
    }
    current = (current as Record<string, unknown>)[part];
  }

  return { found: true, value: current };
}

type KeyKind = 'string' | 'int' | 'bool' | 'auth' | 'stringArray' | 'rules' | 'upstreamProxy' | 'upstreamRoutes';

interface KeySchema {
  kind: KeyKind;
  nullable?: boolean;
}

const CONFIG_KEY_SCHEMA: Record<string, KeySchema> = {
  host: { kind: 'string' },
  dataDir: { kind: 'string', nullable: true },
  proxyPort: { kind: 'int' },
  uiPort: { kind: 'int' },
  cdcThresholdBytes: { kind: 'int' },
  responseCdcThresholdBytes: { kind: 'int' },
  maxInspectBytes: { kind: 'int' },
  captureBodies: { kind: 'bool' },
  verbose: { kind: 'bool' },
  llmHosts: { kind: 'stringArray' },
  rules: { kind: 'rules' },
  upstreamProxy: { kind: 'upstreamProxy', nullable: true },
  'upstreamProxy.url': { kind: 'string', nullable: true },
  'upstreamProxy.auth': { kind: 'auth' },
  'upstreamProxy.spn': { kind: 'string', nullable: true },
  'upstreamProxy.tokenCommand': { kind: 'string', nullable: true },
  'upstreamProxy.username': { kind: 'string', nullable: true },
  'upstreamProxy.password': { kind: 'string', nullable: true },
  'upstreamProxy.bypass': { kind: 'stringArray' },
  'upstreamProxy.routes': { kind: 'upstreamRoutes' },
  'upstreamProxy.caFile': { kind: 'string', nullable: true },
  'upstreamProxy.useSystemCa': { kind: 'bool' },
};

function isJsonContainerKind(kind: KeyKind): boolean {
  return (
    kind === 'stringArray' ||
    kind === 'rules' ||
    kind === 'upstreamProxy' ||
    kind === 'upstreamRoutes'
  );
}

function readJsonFromPath(filePath: string): unknown {
  const resolved = path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`JSON file not found: ${resolved}`);
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function validateStringArray(key: string, value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    throw new Error(`"${key}" must be a JSON array of strings`);
  }
  return value;
}

function validateRules(value: unknown): MockRule[] {
  if (!Array.isArray(value)) {
    throw new Error('"rules" must be a JSON array of rule objects');
  }
  for (let i = 0; i < value.length; i++) {
    const r = value[i] as Record<string, unknown> | null;
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      throw new Error(`"rules[${i}]" must be an object`);
    }
    if (typeof r.match !== 'string' || !r.match.trim()) {
      throw new Error(`"rules[${i}].match" must be a non-empty string`);
    }
    if (typeof r.status !== 'number' || !Number.isInteger(r.status) || r.status < 100 || r.status > 599) {
      throw new Error(`"rules[${i}].status" must be an HTTP status integer (100-599)`);
    }
  }
  return value as MockRule[];
}

function validateUpstreamRoutes(value: unknown, fieldName = 'upstreamProxy.routes'): UpstreamRouteRule[] {
  if (!Array.isArray(value)) {
    throw new Error(`"${fieldName}" must be a JSON array of route objects`);
  }
  for (let i = 0; i < value.length; i++) {
    const r = value[i] as Record<string, unknown> | null;
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      throw new Error(`"${fieldName}[${i}]" must be an object`);
    }
    if (typeof r.match !== 'string' || !r.match.trim()) {
      throw new Error(`"${fieldName}[${i}].match" must be a non-empty string`);
    }
    if (r.method !== undefined && (typeof r.method !== 'string' || !r.method.trim())) {
      throw new Error(`"${fieldName}[${i}].method" must be a non-empty string`);
    }
    if (typeof r.proxy === 'string') {
      if (!r.proxy.trim()) {
        throw new Error(`"${fieldName}[${i}].proxy" must be a non-empty string or object`);
      }
    } else if (r.proxy && typeof r.proxy === 'object' && !Array.isArray(r.proxy)) {
      const p = r.proxy as Record<string, unknown>;
      if (typeof p.url !== 'string' || !p.url.trim()) {
        throw new Error(`"${fieldName}[${i}].proxy.url" must be a non-empty string`);
      }
      if (p.auth !== undefined && p.auth !== null && !parseAuthMode(String(p.auth))) {
        throw new Error(`"${fieldName}[${i}].proxy.auth" must be one of: none, basic, negotiate, auto`);
      }
    } else {
      throw new Error(`"${fieldName}[${i}].proxy" must be "direct", "default", a proxy URL, or a proxy object`);
    }
  }
  return value as UpstreamRouteRule[];
}

function validateUpstreamProxy(value: unknown): UpstreamProxyConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('"upstreamProxy" must be a JSON object or null');
  }
  const obj = value as Record<string, unknown>;
  const hasUrl = typeof obj.url === 'string' && Boolean(obj.url.trim());
  const hasRoutes = Array.isArray(obj.routes) && obj.routes.length > 0;
  if (obj.url !== undefined && obj.url !== null && !hasUrl) {
    throw new Error('"upstreamProxy.url" must be a non-empty string');
  }
  if (!hasUrl && !hasRoutes) {
    throw new Error('"upstreamProxy" requires a non-empty "url" or at least one entry in "routes"');
  }
  if (obj.auth !== undefined && obj.auth !== null && !parseAuthMode(String(obj.auth))) {
    throw new Error('"upstreamProxy.auth" must be one of: none, basic, negotiate, auto');
  }
  if (obj.bypass !== undefined && obj.bypass !== null) {
    validateStringArray('upstreamProxy.bypass', obj.bypass);
  }
  if (obj.routes !== undefined && obj.routes !== null) {
    validateUpstreamRoutes(obj.routes);
  }
  return value as UpstreamProxyConfig;
}

function resolveAndValidateValue(key: string, rawValue: string, schema: KeySchema): unknown {
  let loadedFromJson = false;
  let candidate: unknown = rawValue;

  if (rawValue.startsWith('@')) {
    candidate = readJsonFromPath(rawValue.slice(1));
    loadedFromJson = true;
  } else if (isJsonContainerKind(schema.kind)) {
    if (rawValue === 'null' && schema.nullable) {
      return null;
    }
    if (rawValue.toLowerCase().endsWith('.json') && fs.existsSync(path.resolve(process.cwd(), rawValue))) {
      candidate = readJsonFromPath(rawValue);
      loadedFromJson = true;
    } else if (rawValue.trim().startsWith('[') || rawValue.trim().startsWith('{')) {
      try {
        candidate = JSON.parse(rawValue);
        loadedFromJson = true;
      } catch (err) {
        throw new Error(
          `Invalid inline JSON for "${key}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      throw new Error(
        `"${key}" expects a JSON file path (e.g. /path/file.json or @/path/file.json) or inline JSON`,
      );
    }
  } else if (rawValue === 'null') {
    if (schema.nullable) return null;
    throw new Error(`"${key}" cannot be null`);
  }

  switch (schema.kind) {
    case 'string':
      if (typeof candidate !== 'string') {
        throw new Error(`"${key}" must be a string`);
      }
      return candidate;
    case 'int': {
      const n = loadedFromJson ? candidate : Number(candidate);
      if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0) {
        throw new Error(`"${key}" must be a positive integer`);
      }
      return n;
    }
    case 'bool': {
      if (typeof candidate === 'boolean') return candidate;
      const parsed = parseBoolean(String(candidate));
      if (parsed === undefined) {
        throw new Error(`"${key}" must be a boolean (true or false)`);
      }
      return parsed;
    }
    case 'auth': {
      const parsed = parseAuthMode(String(candidate));
      if (!parsed) {
        throw new Error(`"${key}" must be one of: none, basic, negotiate, auto`);
      }
      return parsed;
    }
    case 'stringArray':
      return validateStringArray(key, candidate);
    case 'rules':
      return validateRules(candidate);
    case 'upstreamRoutes':
      return validateUpstreamRoutes(candidate);
    case 'upstreamProxy':
      if (candidate === null && schema.nullable) return null;
      return validateUpstreamProxy(candidate);
  }
}

export interface ApplyConfigResult {
  configPath: string;
  updatedKeys: string[];
  config: Record<string, unknown>;
}

/**
 * Applies one or more `key=value` assignments directly to `config.json` with
 * schema validation, JSON file loading for array/object keys, dotted nested
 * paths, replace semantics, and atomic temp-file + rename persistence.
 */
export function applyConfigAssignments(
  configPath: string,
  assignments: string[],
  options: { isDefaultPath?: boolean } = {},
): ApplyConfigResult {
  if (assignments.length === 0) {
    throw new Error('No config assignments provided');
  }

  // Validate and parse all assignments BEFORE touching disk
  const parsedUpdates: Array<{ key: string; value: unknown }> = [];
  for (const entry of assignments) {
    const eqIdx = entry.indexOf('=');
    if (eqIdx <= 0) {
      throw new Error(`Invalid assignment "${entry}". Expected key=value.`);
    }
    const key = entry.slice(0, eqIdx).trim();
    const rawValue = entry.slice(eqIdx + 1);
    const schema = CONFIG_KEY_SCHEMA[key];
    if (!schema) {
      const validKeys = Object.keys(CONFIG_KEY_SCHEMA).join(', ');
      throw new Error(`Unknown config key "${key}". Valid keys: ${validKeys}`);
    }
    const value = resolveAndValidateValue(key, rawValue, schema);
    parsedUpdates.push({ key, value });
  }

  if (options.isDefaultPath) {
    try {
      ensureConfigFiles();
    } catch {
      // Proceed to create target directly
    }
  }

  const existing = readJsonFile<Record<string, unknown>>(configPath) ?? {};
  const next: Record<string, unknown> = { ...existing };

  for (const { key, value } of parsedUpdates) {
    const parts = key.split('.');
    if (parts.length === 1) {
      next[parts[0]] = value;
    } else if (parts.length === 2) {
      const [parentKey, childKey] = parts;
      const existingParent = next[parentKey];
      const parentObj =
        existingParent && typeof existingParent === 'object' && !Array.isArray(existingParent)
          ? { ...(existingParent as Record<string, unknown>) }
          : {};
      parentObj[childKey] = value;
      next[parentKey] = parentObj;
    }
  }

  writeJsonAtomic(configPath, next);

  return {
    configPath,
    updatedKeys: parsedUpdates.map((u) => u.key),
    config: next,
  };
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}
