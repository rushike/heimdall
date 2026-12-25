import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface InstallServiceOptions {
  scriptPath: string;
  configPath: string;
  dataDir: string;
  nodeArgs?: string[];
  label?: string;
}

export interface InstallServiceResult {
  platform: string;
  filePath: string;
  activated: boolean;
}

const DEFAULT_LABEL = 'com.rushike.heimdall';

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function getServiceFilePath(label = DEFAULT_LABEL): string {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
  }
  return path.join(os.homedir(), '.config', 'systemd', 'user', 'heimdall.service');
}

export function renderLaunchdPlist(opts: InstallServiceOptions): string {
  const label = opts.label || DEFAULT_LABEL;
  const programArgs = [
    process.execPath,
    ...(opts.nodeArgs ?? []),
    opts.scriptPath,
    'start',
    '--config',
    opts.configPath,
  ];
  const logPath = path.join(opts.dataDir, 'heimdall.log');
  const argsXml = programArgs.map((a) => `      <string>${escapeXml(a)}</string>`).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${escapeXml(label)}</string>
    <key>ProgramArguments</key>
    <array>
${argsXml}
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${escapeXml(logPath)}</string>
    <key>StandardErrorPath</key>
    <string>${escapeXml(logPath)}</string>
  </dict>
</plist>
`;
}

export function renderSystemdUnit(opts: InstallServiceOptions): string {
  const quote = (s: string) => (s.includes(' ') ? `"${s.replace(/"/g, '\\"')}"` : s);
  const execStart = [
    quote(process.execPath),
    ...(opts.nodeArgs ?? []).map(quote),
    quote(opts.scriptPath),
    'start',
    '--config',
    quote(opts.configPath),
  ].join(' ');

  return `[Unit]
Description=Heimdall LLM Token & Metadata Proxy
After=network-online.target

[Service]
Type=simple
ExecStart=${execStart}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`;
}

export function installUserService(opts: InstallServiceOptions): InstallServiceResult {
  const label = opts.label || DEFAULT_LABEL;
  const filePath = getServiceFilePath(label);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.mkdirSync(opts.dataDir, { recursive: true });

  if (process.platform === 'darwin') {
    fs.writeFileSync(filePath, renderLaunchdPlist(opts), 'utf8');
    let activated = false;
    try {
      const uid = typeof process.getuid === 'function' ? process.getuid() : '';
      if (uid !== '') {
        try {
          execFileSync('launchctl', ['bootout', `gui/${uid}`, filePath], { stdio: 'ignore' });
        } catch {
          // Ignore if not currently loaded
        }
        execFileSync('launchctl', ['bootstrap', `gui/${uid}`, filePath], { stdio: 'ignore' });
        activated = true;
      }
    } catch {
      activated = false;
    }
    return { platform: 'darwin', filePath, activated };
  }

  if (process.platform === 'linux') {
    fs.writeFileSync(filePath, renderSystemdUnit(opts), 'utf8');
    let activated = false;
    try {
      execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
      execFileSync('systemctl', ['--user', 'enable', '--now', 'heimdall.service'], { stdio: 'ignore' });
      activated = true;
    } catch {
      activated = false;
    }
    return { platform: 'linux', filePath, activated };
  }

  throw new Error(`Automatic user service installation is not supported on ${process.platform}.`);
}

export function uninstallUserService(label = DEFAULT_LABEL): { removed: boolean; filePath: string } {
  const filePath = getServiceFilePath(label);
  if (process.platform === 'darwin') {
    try {
      const uid = typeof process.getuid === 'function' ? process.getuid() : '';
      if (uid !== '') {
        execFileSync('launchctl', ['bootout', `gui/${uid}`, filePath], { stdio: 'ignore' });
      }
    } catch {
      // Ignore if not loaded
    }
  } else if (process.platform === 'linux') {
    try {
      execFileSync('systemctl', ['--user', 'disable', '--now', 'heimdall.service'], { stdio: 'ignore' });
    } catch {
      // Ignore if not enabled
    }
  }

  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
    return { removed: true, filePath };
  }
  return { removed: false, filePath };
}
