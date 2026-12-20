import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_INSPECT_BYTES, loadConfig } from '../src/config.js';

describe('proxy resource defaults', () => {
  it('limits per-exchange body inspection to 50 MiB and enables captureBodies by default', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-config-test-'));
    try {
      expect(DEFAULT_MAX_INSPECT_BYTES).toBe(50 * 1024 * 1024);
      const cfg = loadConfig({ dataDir });
      expect(cfg.maxInspectBytes).toBe(DEFAULT_MAX_INSPECT_BYTES);
      expect(cfg.captureBodies).toBe(true);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('allows the inspection limit to be configured', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heimdall-config-test-'));
    try {
      expect(loadConfig({ dataDir, maxInspectBytes: 1024 }).maxInspectBytes).toBe(1024);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
