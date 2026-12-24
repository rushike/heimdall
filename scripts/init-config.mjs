#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(__dirname, '..');
const defaultSourcePath = path.join(packageRoot, 'config.default.json');

export function getConfigDir() {
  return process.env.HEIMDALL_CONFIG_DIR || path.join(os.homedir(), '.heimdall');
}

export function initConfigFiles(configDir = getConfigDir()) {
  if (!fs.existsSync(defaultSourcePath)) {
    return { configDir, defaultPath: null, configPath: null, createdConfig: false };
  }

  fs.mkdirSync(configDir, { recursive: true });

  const defaultPath = path.join(configDir, 'config.default.json');
  const configPath = path.join(configDir, 'config.json');

  // Always refresh the reference defaults file
  fs.copyFileSync(defaultSourcePath, defaultPath);

  // Never overwrite an existing user config.json
  let createdConfig = false;
  if (!fs.existsSync(configPath)) {
    fs.copyFileSync(defaultSourcePath, configPath);
    createdConfig = true;
  }

  return { configDir, defaultPath, configPath, createdConfig };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const res = initConfigFiles();
    if (res.defaultPath) {
      console.log(`heimdall: synced ${res.defaultPath}`);
    }
    if (res.createdConfig && res.configPath) {
      console.log(`heimdall: initialized ${res.configPath}`);
    }
  } catch (err) {
    // Do not fail npm/pnpm install if home directory is read-only or unavailable
    console.warn(`heimdall: skipped config init (${err instanceof Error ? err.message : String(err)})`);
  }
}
