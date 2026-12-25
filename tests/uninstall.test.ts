import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectInstallTarget, runUninstall } from '../src/uninstall.js';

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

describe('heimdall uninstall', () => {
  it('detects global, prefix, and local install targets accurately', () => {
    const globalTarget = detectInstallTarget(
      '/usr/local/lib/node_modules/heimdall/dist/cli.js',
      undefined,
      '/usr/local/lib/node_modules',
    );
    expect(globalTarget.mode).toBe('global');

    const prefixTarget = detectInstallTarget(
      '/home/alice/dev/heimdall/lib/node_modules/heimdall/dist/cli.js',
      undefined,
      '/usr/local/lib/node_modules',
    );
    expect(prefixTarget.mode).toBe('prefix');
    expect(prefixTarget.prefix).toBe(path.resolve('/home/alice/dev/heimdall'));

    const explicitPrefix = detectInstallTarget(
      '/tmp/repo/dist/cli.js',
      '/opt/custom-prefix',
      '/usr/local/lib/node_modules',
    );
    expect(explicitPrefix.mode).toBe('prefix');
    expect(explicitPrefix.prefix).toBe(path.resolve('/opt/custom-prefix'));

    const localTarget = detectInstallTarget(
      '/Users/alice/workspace/repos/heimdall/dist/cli.js',
      undefined,
      '/usr/local/lib/node_modules',
    );
    expect(localTarget.mode).toBe('local');
  });

  it('respects --dry-run and deletes configDir/dataDir cleanly with --yes in local mode', async () => {
    const configDir = makeTempDir('heimdall-uninst-cfg-');
    const dataDir = makeTempDir('heimdall-uninst-data-');
    fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ dataDir }), 'utf8');
    fs.writeFileSync(path.join(dataDir, 'proxy.db'), 'fake', 'utf8');

    const dry = await runUninstall({
      configDir,
      dataDir,
      dryRun: true,
      scriptPath: '/Users/alice/workspace/heimdall/dist/cli.js',
      globalNpmRoot: '/usr/local/lib/node_modules',
    });
    expect(dry.dryRun).toBe(true);
    expect(fs.existsSync(configDir)).toBe(true);
    expect(fs.existsSync(dataDir)).toBe(true);

    const res = await runUninstall({
      configDir,
      dataDir,
      yes: true,
      skipService: true,
      scriptPath: '/Users/alice/workspace/heimdall/dist/cli.js',
      globalNpmRoot: '/usr/local/lib/node_modules',
    });
    expect(res.removedConfigDir).toBe(true);
    expect(res.removedDataDir).toBe(true);
    expect(res.uninstalledPackage).toBe(false);
    expect(fs.existsSync(configDir)).toBe(false);
    expect(fs.existsSync(dataDir)).toBe(false);
  });
});
