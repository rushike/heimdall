import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface DaemonStatus {
  running: boolean;
  pid: number | null;
  pidFile: string;
  logFile: string;
}

export interface StopDaemonResult {
  stopped: boolean;
  pid: number | null;
  forced: boolean;
}

export function getPidFilePath(dataDir: string): string {
  return path.join(dataDir, 'heimdall.pid');
}

export function getLogFilePath(dataDir: string): string {
  return path.join(dataDir, 'heimdall.log');
}

export function readPid(dataDir: string): number | null {
  const pidFile = getPidFilePath(dataDir);
  try {
    const raw = fs.readFileSync(pidFile, 'utf8').trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function writePidFile(dataDir: string, pid: number): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(getPidFilePath(dataDir), `${pid}\n`, 'utf8');
}

export function removePidFile(dataDir: string, expectedPid?: number): void {
  const pidFile = getPidFilePath(dataDir);
  if (expectedPid !== undefined) {
    const current = readPid(dataDir);
    if (current !== expectedPid) return;
  }
  try {
    fs.unlinkSync(pidFile);
  } catch {
    // Ignore if already removed
  }
}

export function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export function getDaemonStatus(dataDir: string): DaemonStatus {
  const pidFile = getPidFilePath(dataDir);
  const logFile = getLogFilePath(dataDir);
  const pid = readPid(dataDir);

  if (pid === null) {
    return { running: false, pid: null, pidFile, logFile };
  }

  if (isProcessRunning(pid)) {
    return { running: true, pid, pidFile, logFile };
  }

  // Clean up stale PID file
  removePidFile(dataDir, pid);
  return { running: false, pid: null, pidFile, logFile };
}

export function readLogTail(dataDir: string, lines = 50): string {
  const logFile = getLogFilePath(dataDir);
  try {
    const content = fs.readFileSync(logFile, 'utf8');
    const allLines = content.split(/\r?\n/);
    if (allLines.length > 0 && allLines[allLines.length - 1] === '') {
      allLines.pop();
    }
    return allLines.slice(-Math.max(1, lines)).join('\n');
  } catch {
    return '';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function stopDaemon(dataDir: string, timeoutMs = 5000): Promise<StopDaemonResult> {
  const status = getDaemonStatus(dataDir);
  if (!status.running || status.pid === null) {
    return { stopped: false, pid: null, forced: false };
  }

  const pid = status.pid;
  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
      removePidFile(dataDir, pid);
      return { stopped: true, pid, forced: false };
    }
    throw err;
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessRunning(pid)) {
      removePidFile(dataDir, pid);
      return { stopped: true, pid, forced: false };
    }
    await sleep(100);
  }

  // Fallback force kill
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Ignore if exited right before SIGKILL
  }
  await sleep(100);
  removePidFile(dataDir, pid);
  return { stopped: true, pid, forced: true };
}

export interface StartDaemonOptions {
  dataDir: string;
  scriptPath: string;
  args: string[];
  /** Extra Node.js CLI flags (e.g. `--use-system-ca`) placed before `scriptPath`. */
  nodeArgs?: string[];
  startupCheckMs?: number;
}

export async function startDaemonProcess(opts: StartDaemonOptions): Promise<{
  pid: number;
  pidFile: string;
  logFile: string;
}> {
  const existing = getDaemonStatus(opts.dataDir);
  if (existing.running && existing.pid !== null) {
    throw new Error(`heimdall is already running (PID ${existing.pid})`);
  }

  fs.mkdirSync(opts.dataDir, { recursive: true });
  const logFile = getLogFilePath(opts.dataDir);
  const pidFile = getPidFilePath(opts.dataDir);

  const outFd = fs.openSync(logFile, 'a');
  let childPid: number | undefined;
  try {
    const child = spawn(
      process.execPath,
      [...(opts.nodeArgs ?? []), opts.scriptPath, ...opts.args],
      {
        detached: true,
        stdio: ['ignore', outFd, outFd],
        env: process.env,
      },
    );
    childPid = child.pid;
    if (!childPid) {
      throw new Error('Failed to spawn heimdall daemon process');
    }
    writePidFile(opts.dataDir, childPid);
    child.unref();
  } finally {
    fs.closeSync(outFd);
  }

  const waitMs = opts.startupCheckMs ?? 300;
  if (waitMs > 0) {
    await sleep(waitMs);
    if (!isProcessRunning(childPid)) {
      removePidFile(opts.dataDir, childPid);
      const tail = readLogTail(opts.dataDir, 20);
      throw new Error(
        `heimdall daemon exited immediately after launch.${tail ? `\nRecent log:\n${tail}` : ''}`,
      );
    }
  }

  return { pid: childPid, pidFile, logFile };
}
