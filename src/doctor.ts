import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDefaultConfigPath, loadConfig, type ProxyConfig } from './config.js';
import { getDaemonStatus } from './daemon.js';
import { HeimdallDB } from './db/sqlite.js';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';

export interface DoctorCheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheckResult[];
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function getDefaultSpn(proxyUrl: string): string {
  try {
    return `HTTP@${new URL(proxyUrl).hostname}`;
  } catch {
    return '';
  }
}

export function checkKerberosToken(spn: string, tokenCommand?: string | null): DoctorCheckResult {
  if (!spn) {
    return { name: 'Kerberos token', status: 'fail', detail: 'No SPN configured' };
  }
  if (tokenCommand) {
    const res = spawnSync(tokenCommand, [spn, ''], {
      encoding: 'utf8',
      timeout: 10000,
      shell: true,
    });
    if (res.status === 0 && res.stdout?.trim()) {
      return { name: 'Kerberos token', status: 'ok', detail: `tokenCommand succeeded for ${spn}` };
    }
    return {
      name: 'Kerberos token',
      status: 'warn',
      detail: (res.stderr || res.error?.message || 'tokenCommand returned empty output').trim(),
    };
  }

  const helper = path.resolve(__dirname, '..', 'scripts', 'kerberos-token.mjs');
  if (!fs.existsSync(helper)) {
    return { name: 'Kerberos token', status: 'fail', detail: `Helper not found at ${helper}` };
  }
  const res = spawnSync(process.execPath, [helper, spn], {
    encoding: 'utf8',
    timeout: 10000,
  });
  if (res.status === 0 && res.stdout?.trim()) {
    return { name: 'Kerberos token', status: 'ok', detail: `SPNEGO token generated for ${spn}` };
  }
  return {
    name: 'Kerberos token',
    status: 'warn',
    detail: (res.stderr || res.error?.message || 'No token returned (check kinit / python gssapi)').trim(),
  };
}

function checkTcpReachable(proxyUrl: string, timeoutMs = 3000): Promise<DoctorCheckResult> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(proxyUrl);
    } catch {
      resolve({ name: 'Upstream proxy', status: 'fail', detail: `Invalid URL: ${proxyUrl}` });
      return;
    }

    const host = parsed.hostname;
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    const socket = net.connect({ host, port });
    let settled = false;
    const done = (result: DoctorCheckResult) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.on('connect', () => {
      done({ name: 'Upstream proxy', status: 'ok', detail: `TCP reachable at ${host}:${port}` });
    });
    socket.on('timeout', () => {
      done({ name: 'Upstream proxy', status: 'warn', detail: `Timed out connecting to ${host}:${port}` });
    });
    socket.on('error', (err) => {
      done({ name: 'Upstream proxy', status: 'warn', detail: `Cannot reach ${host}:${port}: ${err.message}` });
    });
  });
}

export async function runDoctor(opts: { configPath?: string; dataDir?: string } = {}): Promise<DoctorReport> {
  const checks: DoctorCheckResult[] = [];
  const configPath = opts.configPath ? path.resolve(opts.configPath) : getDefaultConfigPath();
  const config: ProxyConfig = loadConfig(
    opts.dataDir ? { dataDir: path.resolve(opts.dataDir) } : {},
    { configPath: opts.configPath },
  );

  // 1. Node.js version
  const [majorStr, minorStr] = process.versions.node.split('.');
  const major = Number(majorStr);
  const minor = Number(minorStr);
  const hasSystemCa = major > 22 || (major === 22 && minor >= 15);
  checks.push({
    name: 'Node.js',
    status: major >= 22 ? 'ok' : 'fail',
    detail: `v${process.versions.node}${hasSystemCa ? ' (--use-system-ca supported)' : ' (upgrade >= 22.15 for --use-system-ca)'}`,
  });

  // 2. Config file
  checks.push({
    name: 'Config file',
    status: fs.existsSync(configPath) ? 'ok' : 'warn',
    detail: fs.existsSync(configPath) ? configPath : `Not found (using defaults): ${configPath}`,
  });

  // 3. Data directory & SQLite
  const dbPath = path.join(config.dataDir, 'proxy.db');
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const db = new HeimdallDB(dbPath);
    db.close();
    checks.push({ name: 'SQLite DB', status: 'ok', detail: dbPath });
  } catch (err) {
    checks.push({
      name: 'SQLite DB',
      status: 'fail',
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // 4. Root CA & bundle
  const caCert = path.join(config.dataDir, 'ca-cert.pem');
  const caBundle = path.join(config.dataDir, 'ca-bundle.pem');
  if (fs.existsSync(caCert) && fs.existsSync(caBundle)) {
    checks.push({ name: 'Local CA', status: 'ok', detail: `${caCert} + ca-bundle.pem` });
  } else {
    checks.push({
      name: 'Local CA',
      status: 'warn',
      detail: `Missing in ${config.dataDir} (run "heimdall init" or "heimdall start")`,
    });
  }

  if (config.upstreamProxy?.caFile) {
    checks.push({
      name: 'Extra CA file',
      status: fs.existsSync(config.upstreamProxy.caFile) ? 'ok' : 'fail',
      detail: fs.existsSync(config.upstreamProxy.caFile)
        ? config.upstreamProxy.caFile
        : `File not found: ${config.upstreamProxy.caFile}`,
    });
  }

  // 5. Upstream proxy & Kerberos
  if (config.upstreamProxy?.url) {
    checks.push(await checkTcpReachable(config.upstreamProxy.url));
    if (config.upstreamProxy.auth === 'negotiate') {
      const spn = config.upstreamProxy.spn || getDefaultSpn(config.upstreamProxy.url);
      checks.push(checkKerberosToken(spn, config.upstreamProxy.tokenCommand));
    } else {
      checks.push({
        name: 'Kerberos token',
        status: 'skip',
        detail: `auth=${config.upstreamProxy.auth ?? 'none'}`,
      });
    }
  } else {
    checks.push({ name: 'Upstream proxy', status: 'skip', detail: 'Not configured (direct outbound)' });
  }

  // 6. Daemon status
  const status = getDaemonStatus(config.dataDir);
  checks.push({
    name: 'Daemon status',
    status: status.running ? 'ok' : 'warn',
    detail: status.running ? `running (PID ${status.pid})` : 'stopped',
  });

  const ok = !checks.some((c) => c.status === 'fail');
  return { ok, checks };
}

export function formatDoctorReport(report: DoctorReport): string {
  const tagMap: Record<CheckStatus, string> = {
    ok: '[OK]  ',
    warn: '[WARN]',
    fail: '[FAIL]',
    skip: '[SKIP]',
  };
  return report.checks.map((c) => `${tagMap[c.status]} ${c.name}: ${c.detail}`).join('\n');
}
