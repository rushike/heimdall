import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getDaemonStatus,
  getPidFilePath,
  readLogTail,
  startDaemonProcess,
  stopDaemon,
  writePidFile,
} from '../src/daemon.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-daemon-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      await stopDaemon(dir, 1000);
    } catch {
      // ignore
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('daemon lifecycle manager', () => {
  it('cleans up stale PID files automatically', () => {
    const dataDir = makeTempDir();
    writePidFile(dataDir, 999999);
    const status = getDaemonStatus(dataDir);
    expect(status.running).toBe(false);
    expect(status.pid).toBeNull();
    expect(fs.existsSync(getPidFilePath(dataDir))).toBe(false);
  });

  it('starts a detached process, writes logs, prevents duplicate starts, and stops cleanly', async () => {
    const dataDir = makeTempDir();
    const dummyScript = path.join(dataDir, 'dummy.mjs');
    fs.writeFileSync(
      dummyScript,
      [
        'console.log("daemon-ready");',
        'const timer = setInterval(() => {}, 1000);',
        'process.on("SIGTERM", () => { console.log("daemon-sigterm"); clearInterval(timer); process.exit(0); });',
      ].join('\n'),
    );

    const started = await startDaemonProcess({
      dataDir,
      scriptPath: dummyScript,
      args: [],
      startupCheckMs: 250,
    });
    expect(started.pid).toBeGreaterThan(0);
    expect(getDaemonStatus(dataDir).running).toBe(true);

    // Duplicate start should fail cleanly
    await expect(
      startDaemonProcess({ dataDir, scriptPath: dummyScript, args: [], startupCheckMs: 100 }),
    ).rejects.toThrow(/already running/i);

    expect(readLogTail(dataDir, 10)).toContain('daemon-ready');

    const stopped = await stopDaemon(dataDir, 3000);
    expect(stopped.stopped).toBe(true);
    expect(stopped.forced).toBe(false);
    expect(getDaemonStatus(dataDir).running).toBe(false);
    expect(readLogTail(dataDir, 10)).toContain('daemon-sigterm');
  });
});
