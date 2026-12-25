import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatDoctorReport, runDoctor } from '../src/doctor.js';
import { renderLaunchdPlist, renderSystemdUnit } from '../src/service.js';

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

describe('doctor and user service helpers', () => {
  it('runs doctor checks cleanly against a temp config and dataDir', async () => {
    const dir = makeTempDir('heimdall-doc-');
    const configPath = path.join(dir, 'config.json');
    const dataDir = path.join(dir, 'data');
    fs.writeFileSync(configPath, JSON.stringify({ dataDir }), 'utf8');

    const report = await runDoctor({ configPath, dataDir });
    expect(report.ok).toBe(true);
    const text = formatDoctorReport(report);
    expect(text).toContain('Node.js');
    expect(text).toContain('SQLite DB');
    expect(text).toContain('Daemon status');
  });

  it('renders launchd plist and systemd unit with --use-system-ca when passed', () => {
    const opts = {
      scriptPath: '/opt/heimdall/dist/cli.js',
      configPath: '/Users/test/.heimdall/config.json',
      dataDir: '/Users/test/heimdall-data',
      nodeArgs: ['--use-system-ca'],
    };

    const plist = renderLaunchdPlist(opts);
    expect(plist).toContain('<string>--use-system-ca</string>');
    expect(plist).toContain('<string>com.rushike.heimdall</string>');

    const unit = renderSystemdUnit(opts);
    expect(unit).toContain('--use-system-ca');
    expect(unit).toContain('Restart=on-failure');
  });
});
