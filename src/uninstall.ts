import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { getConfigDir, getDefaultDataDir, type RawConfigFile } from './config.js';
import { stopDaemon } from './daemon.js';
import { uninstallUserService } from './service.js';

export type InstallMode = 'global' | 'prefix' | 'local';

export interface InstallTarget {
  mode: InstallMode;
  prefix?: string;
  packageDir: string;
}

export interface UninstallOptions {
  configDir?: string;
  config?: string;
  dataDir?: string;
  prefix?: string;
  yes?: boolean;
  dryRun?: boolean;
  removeKeychain?: boolean;
  scriptPath?: string;
  /** Internal override for testing global npm root detection. */
  globalNpmRoot?: string | null;
  /** Internal override for testing so unit tests never touch real launchd/systemd services. */
  skipService?: boolean;
}

export interface UninstallResult {
  dryRun: boolean;
  configDir: string;
  configPath: string;
  dataDir: string;
  target: InstallTarget;
  stoppedDaemon: boolean;
  removedService: boolean;
  removedConfigDir: boolean;
  removedDataDir: boolean;
  removedKeychainCert: boolean;
  uninstalledPackage: boolean;
}

function readGlobalNpmRoot(): string | null {
  try {
    const out = execFileSync('npm', ['root', '-g'], { encoding: 'utf8', timeout: 5000 }).trim();
    return out ? path.resolve(out) : null;
  } catch {
    return null;
  }
}

export function detectInstallTarget(
  scriptPath: string,
  explicitPrefix?: string,
  globalNpmRootOverride?: string | null,
): InstallTarget {
  const resolvedScript = (() => {
    try {
      return fs.realpathSync(scriptPath);
    } catch {
      return path.resolve(scriptPath);
    }
  })();

  const packageDir = path.resolve(path.dirname(resolvedScript), '..');

  if (explicitPrefix) {
    return {
      mode: 'prefix',
      prefix: path.resolve(explicitPrefix),
      packageDir,
    };
  }

  // Normalize slashes for cross-platform matching
  const normalized = packageDir.replace(/\\/g, '/');
  const unixMatch = normalized.match(/^(.*)\/lib\/node_modules\/heimdall$/);
  const winMatch = normalized.match(/^(.*)\/node_modules\/heimdall$/);
  const matchedPrefix = unixMatch?.[1] ?? winMatch?.[1];

  if (matchedPrefix) {
    const globalRoot =
      globalNpmRootOverride !== undefined ? globalNpmRootOverride : readGlobalNpmRoot();
    if (globalRoot) {
      const normGlobalRoot = path.resolve(globalRoot).replace(/\\/g, '/');
      if (path.resolve(packageDir).replace(/\\/g, '/') === `${normGlobalRoot}/heimdall`) {
        return { mode: 'global', packageDir };
      }
    }
    return {
      mode: 'prefix',
      prefix: path.resolve(matchedPrefix),
      packageDir,
    };
  }

  return { mode: 'local', packageDir };
}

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

export async function runUninstall(opts: UninstallOptions = {}): Promise<UninstallResult> {
  const configDir = opts.configDir
    ? path.resolve(opts.configDir)
    : opts.config
      ? path.dirname(path.resolve(opts.config))
      : path.resolve(getConfigDir());
  const configPath = opts.config
    ? path.resolve(opts.config)
    : path.join(configDir, 'config.json');

  const existing = readExistingConfig(configPath);
  const dataDir = opts.dataDir
    ? path.resolve(opts.dataDir)
    : path.resolve(existing.dataDir || process.env.HEIMDALL_DATA_DIR || getDefaultDataDir());

  const target = detectInstallTarget(
    opts.scriptPath || process.argv[1] || process.cwd(),
    opts.prefix,
    opts.globalNpmRoot,
  );

  const dryRun = Boolean(opts.dryRun);
  const interactive = !opts.yes && !dryRun && Boolean(input.isTTY && output.isTTY);
  const rl = interactive ? readline.createInterface({ input, output }) : null;

  const askConfirm = async (label: string, defaultValue: boolean): Promise<boolean> => {
    if (!rl) return Boolean(opts.yes);
    const hint = defaultValue ? 'Y/n' : 'y/N';
    const answer = (await rl.question(`${label} [${hint}]: `)).trim().toLowerCase();
    if (!answer) return defaultValue;
    return answer === 'y' || answer === 'yes';
  };

  console.log(`${dryRun ? '[dry-run] ' : ''}Heimdall uninstall plan:`);
  console.log(`  1. Stop running daemon & remove user service (if installed)`);
  console.log(`  2. Remove config dir:   ${configDir}${fs.existsSync(configDir) ? '' : ' (not found)'}`);
  console.log(`  3. Remove data dir:     ${dataDir}${fs.existsSync(dataDir) ? '' : ' (not found)'}`);
  if (process.platform === 'darwin') {
    console.log(`  4. Optional: remove "Heimdall Local Root CA" from macOS login keychain`);
  }
  if (target.mode === 'global') {
    console.log(`  5. Uninstall package:   npm uninstall -g heimdall`);
  } else if (target.mode === 'prefix') {
    console.log(`  5. Uninstall package:   npm uninstall -g --prefix "${target.prefix}" heimdall`);
  } else {
    console.log(`  5. Local source clone:  skip deleting ${target.packageDir}`);
  }
  console.log('');

  const result: UninstallResult = {
    dryRun,
    configDir,
    configPath,
    dataDir,
    target,
    stoppedDaemon: false,
    removedService: false,
    removedConfigDir: false,
    removedDataDir: false,
    removedKeychainCert: false,
    uninstalledPackage: false,
  };

  if (dryRun) {
    rl?.close();
    return result;
  }

  try {
    // 1. Stop daemon & uninstall user service
    if (await askConfirm('Stop daemon and remove user service?', true)) {
      const stopRes = await stopDaemon(dataDir);
      if (stopRes.stopped) {
        result.stoppedDaemon = true;
        console.log(`  [OK] Stopped daemon (PID ${stopRes.pid})`);
      }
      if (!opts.skipService) {
        const svcRes = uninstallUserService();
        if (svcRes.removed) {
          result.removedService = true;
          console.log(`  [OK] Removed service file: ${svcRes.filePath}`);
        }
      }
    }

    // 2. Remove configDir
    if (fs.existsSync(configDir) && (await askConfirm(`Remove config directory "${configDir}"?`, false))) {
      fs.rmSync(configDir, { recursive: true, force: true });
      result.removedConfigDir = true;
      console.log(`  [OK] Removed config directory: ${configDir}`);
    }

    // 3. Remove dataDir
    if (fs.existsSync(dataDir) && (await askConfirm(`Remove data directory "${dataDir}" (includes proxy.db & Root CA)?`, false))) {
      fs.rmSync(dataDir, { recursive: true, force: true });
      result.removedDataDir = true;
      console.log(`  [OK] Removed data directory: ${dataDir}`);
    }

    // 4. Optional macOS keychain cleanup (never silent unless --remove-keychain passed)
    if (process.platform === 'darwin') {
      const doKeychain =
        opts.removeKeychain ??
        (interactive
          ? await askConfirm('Remove "Heimdall Local Root CA" from macOS login keychain?', false)
          : false);
      if (doKeychain) {
        const loginKeychain = path.join(os.homedir(), 'Library/Keychains/login.keychain-db');
        try {
          execFileSync(
            'security',
            ['delete-certificate', '-c', 'Heimdall Local Root CA', loginKeychain],
            { stdio: 'inherit' },
          );
          result.removedKeychainCert = true;
          console.log('  [OK] Removed Root CA from macOS login keychain');
        } catch {
          console.warn('  [WARN] Could not remove "Heimdall Local Root CA" from login keychain (may not be present).');
        }
      }
    }

    // 5. Uninstall npm package (never delete a local source clone)
    if (target.mode === 'global') {
      if (await askConfirm('Run "npm uninstall -g heimdall"?', true)) {
        execFileSync('npm', ['uninstall', '-g', 'heimdall'], { stdio: 'inherit' });
        result.uninstalledPackage = true;
      }
    } else if (target.mode === 'prefix' && target.prefix) {
      if (await askConfirm(`Run "npm uninstall -g --prefix ${target.prefix} heimdall"?`, true)) {
        execFileSync('npm', ['uninstall', '-g', '--prefix', target.prefix, 'heimdall'], {
          stdio: 'inherit',
        });
        result.uninstalledPackage = true;
      }
    } else {
      console.log(`  [INFO] Local source clone left intact at: ${target.packageDir}`);
    }

    return result;
  } finally {
    rl?.close();
  }
}
