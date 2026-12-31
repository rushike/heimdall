#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import {
  applyConfigAssignments,
  ensureConfigFiles,
  getConfigDir,
  getConfigValueByPath,
  getDefaultConfigPath,
  loadConfig,
  type ProxyConfig,
  type UpstreamAuthMode,
} from './config.js';
import {
  getDaemonStatus,
  getLogFilePath,
  readLogTail,
  removePidFile,
  startDaemonProcess,
  stopDaemon,
  writePidFile,
} from './daemon.js';
import { HeimdallDB } from './db/sqlite.js';
import { formatDoctorReport, runDoctor } from './doctor.js';
import { linkConversations } from './etl/link-convs.js';
import { startHeimdall } from './index.js';
import { runInitWizard } from './init.js';
import { installUserService, uninstallUserService } from './service.js';
import { ensureRootCA } from './tls/ca.js';
import { runUninstall } from './uninstall.js';

function parseDurationMs(since: string): number {
  if (!since || since === 'all' || since === '0') return 0;
  const match = since.trim().match(/^(\d+)([mhd])$/i);
  if (!match) return 24 * 60 * 60 * 1000;
  const val = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === 'm') return val * 60 * 1000;
  if (unit === 'h') return val * 60 * 60 * 1000;
  if (unit === 'd') return val * 24 * 60 * 60 * 1000;
  return 24 * 60 * 60 * 1000;
}

const program = new Command();

program
  .name('heimdall')
  .description('Universal, fail-open Token & Metadata Tracking Proxy for LLM APIs')
  .version('0.1.0');

function buildStartArgsFromOpts(opts: Record<string, unknown>): string[] {
  const args: string[] = ['start'];
  if (opts.config) args.push('--config', String(opts.config));
  if (opts.port !== undefined) args.push('--port', String(opts.port));
  if (opts.uiPort !== undefined) args.push('--ui-port', String(opts.uiPort));
  if (opts.host !== undefined) args.push('--host', String(opts.host));
  if (opts.dataDir !== undefined) args.push('--data-dir', String(opts.dataDir));
  if (opts.captureBodies === true) args.push('--capture-bodies');
  if (opts.captureBodies === false) args.push('--no-capture-bodies');
  if (opts.upstreamProxy !== undefined) args.push('--upstream-proxy', String(opts.upstreamProxy));
  if (opts.upstreamAuth !== undefined) args.push('--upstream-auth', String(opts.upstreamAuth));
  if (opts.rulesFile !== undefined) args.push('--rules-file', String(opts.rulesFile));
  if (opts.verbose) args.push('--verbose');
  return args;
}

function resolveStartInputs(opts: Record<string, unknown>) {
  const overrides: Partial<ProxyConfig> = {};
  if (opts.port !== undefined) overrides.proxyPort = Number(opts.port);
  if (opts.uiPort !== undefined) overrides.uiPort = Number(opts.uiPort);
  if (opts.host !== undefined) overrides.host = String(opts.host);
  if (opts.dataDir !== undefined) overrides.dataDir = String(opts.dataDir);
  if (opts.captureBodies !== undefined) overrides.captureBodies = Boolean(opts.captureBodies);
  if (opts.verbose !== undefined) overrides.verbose = Boolean(opts.verbose);

  const configOptions = {
    configPath: opts.config ? String(opts.config) : undefined,
    rulesFile: opts.rulesFile ? String(opts.rulesFile) : undefined,
  };

  if (opts.upstreamProxy !== undefined || opts.upstreamAuth !== undefined) {
    const base = loadConfig({}, configOptions);
    const url = opts.upstreamProxy !== undefined ? String(opts.upstreamProxy) : (base.upstreamProxy?.url ?? '');
    if (url) {
      overrides.upstreamProxy = {
        ...(base.upstreamProxy ?? { url }),
        url,
        auth: opts.upstreamAuth !== undefined ? (String(opts.upstreamAuth) as UpstreamAuthMode) : base.upstreamProxy?.auth,
      };
    }
  }

  return { overrides, configOptions };
}

function addStartOptions(cmd: Command): Command {
  return cmd
    .option('--config <path>', 'Path to config.json (default: ~/.heimdall/config.json)')
    .option('-p, --port <number>', 'Proxy listener port')
    .option('--ui-port <number>', 'Web dashboard port')
    .option('--host <host>', 'Listener bind host')
    .option('--data-dir <path>', 'Data directory for proxy.db, .pack files, and Root CA')
    .option('--capture-bodies', 'Persist raw request/response bodies to chunk store')
    .option('--no-capture-bodies', 'Disable persisting raw request/response bodies')
    .option('--upstream-proxy <url>', 'Upstream HTTP proxy URL to forward outbound traffic through')
    .option('--upstream-auth <mode>', 'Upstream proxy auth mode: none | basic | negotiate | auto')
    .option('--rules-file <path>', 'Path to JSON file containing site restriction / mock rules')
    .option('-v, --verbose', 'Log CONNECT tunnels, MITM handshakes, mocks/blocks, and tracked requests');
}

function resolveDaemonNodeArgs(config: ProxyConfig): string[] {
  if (!config.upstreamProxy?.useSystemCa) return [];
  const [majorStr, minorStr] = process.versions.node.split('.');
  const major = Number(majorStr);
  const minor = Number(minorStr);
  if (major > 22 || (major === 22 && minor >= 15)) {
    return ['--use-system-ca'];
  }
  return [];
}

function buildNoProxyValue(config: ProxyConfig, existing?: string): string {
  const parts = [
    ...(existing ? existing.split(',').map((s) => s.trim()).filter(Boolean) : []),
    ...(config.upstreamProxy?.bypass ?? []),
    '127.0.0.1',
    'localhost',
  ];
  return Array.from(new Set(parts)).join(',');
}

program
  .command('doctor')
  .description('Run diagnostic checks for Node.js, config, SQLite, CAs, upstream proxy, and Kerberos')
  .option('--config <path>', 'Path to config.json (default: ~/.heimdall/config.json)')
  .option('--data-dir <path>', 'Data directory override')
  .action(async (opts) => {
    const report = await runDoctor({
      configPath: opts.config ? String(opts.config) : undefined,
      dataDir: opts.dataDir ? String(opts.dataDir) : undefined,
    });
    console.log(formatDoctorReport(report));
    if (!report.ok) {
      process.exit(1);
    }
  });

const serviceCmd = program
  .command('service')
  .description('Install or uninstall a user-level launchd (macOS) or systemd (Linux) service');

serviceCmd
  .command('install')
  .description('Install and start a user-level Heimdall service')
  .option('--config <path>', 'Path to config.json (default: ~/.heimdall/config.json)')
  .option('--data-dir <path>', 'Data directory override')
  .action((opts) => {
    const configPath = opts.config ? path.resolve(String(opts.config)) : getDefaultConfigPath();
    const resolved = loadConfig(
      opts.dataDir ? { dataDir: path.resolve(String(opts.dataDir)) } : {},
      { configPath: opts.config ? String(opts.config) : undefined },
    );
    const res = installUserService({
      scriptPath: currentScriptPath,
      configPath,
      dataDir: resolved.dataDir,
      nodeArgs: resolveDaemonNodeArgs(resolved),
    });
    console.log(`Installed ${res.platform} user service: ${res.filePath}`);
    console.log(`Activated: ${res.activated ? 'yes' : 'no (load manually with launchctl/systemctl)'}`);
  });

serviceCmd
  .command('uninstall')
  .description('Stop and remove the user-level Heimdall service')
  .action(() => {
    const res = uninstallUserService();
    console.log(res.removed ? `Removed service file: ${res.filePath}` : `Service file not found: ${res.filePath}`);
  });

program
  .command('uninstall')
  .description('Stop daemon/service and remove configDir, dataDir, optional keychain CA, and installed package')
  .option('--config-dir <path>', 'Config directory to remove (default: ~/.heimdall)')
  .option('--config <path>', 'Explicit path to config.json')
  .option('--data-dir <path>', 'Data directory override to remove')
  .option('--prefix <dir>', 'Custom npm prefix where Heimdall is installed')
  .option('--remove-keychain', 'Remove "Heimdall Local Root CA" from macOS login keychain')
  .option('--dry-run', 'Show what would be removed without deleting anything')
  .option('-y, --yes', 'Non-interactive mode: proceed without confirmation prompts')
  .action(async (opts) => {
    try {
      await runUninstall({
        configDir: opts.configDir ? String(opts.configDir) : undefined,
        config: opts.config ? String(opts.config) : undefined,
        dataDir: opts.dataDir ? String(opts.dataDir) : undefined,
        prefix: opts.prefix ? String(opts.prefix) : undefined,
        removeKeychain: opts.removeKeychain ? true : undefined,
        dryRun: Boolean(opts.dryRun),
        yes: Boolean(opts.yes),
        scriptPath: currentScriptPath,
      });
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

const currentScriptPath = fileURLToPath(import.meta.url);

program
  .command('init')
  .description('Interactive (or --yes flag-driven) setup wizard for configDir, dataDir, CA, checks, service, and daemon')
  .option('--config-dir <path>', 'Config directory for config.json and config.default.json (default: ~/.heimdall)')
  .option('--config <path>', 'Explicit path to config.json (overrides --config-dir)')
  .option('--data-dir <path>', 'Data directory for proxy.db, packs, and Root CA')
  .option('--host <host>', 'Listener bind host')
  .option('-p, --port <number>', 'Proxy listener port')
  .option('--ui-port <number>', 'Web dashboard port')
  .option('--capture-bodies', 'Persist raw request/response bodies to chunk store')
  .option('--no-capture-bodies', 'Disable persisting raw request/response bodies')
  .option('--verbose', 'Enable verbose logging by default')
  .option('--upstream <url>', 'Upstream corporate HTTP proxy URL')
  .option('--auth <mode>', 'Upstream proxy auth mode: none | auto | negotiate | basic')
  .option('--spn <spn>', 'Kerberos SPN override (default: HTTP@<proxyHost>)')
  .option('--token-command <cmd>', 'Custom command emitting base64 SPNEGO token to stdout')
  .option('--bypass <hosts>', 'Comma-separated hosts bypassing the upstream proxy')
  .option('--extra-ca <path>', 'Path to corporate CA certificate/bundle to merge into ca-bundle.pem')
  .option('--include-macos-keychain', 'Merge macOS System Keychain CAs into ca-bundle.pem')
  .option('--use-system-ca', 'Pass --use-system-ca when spawning the daemon (Node >= 22.15 / 24+)')
  .option('--llm-hosts <hosts>', 'Comma-separated extra llmHosts to append, or @file.json to replace')
  .option('--rules <file>', 'Path to JSON array of mock/block rules to import')
  .option('--trust', 'Trust Heimdall Root CA in macOS login keychain')
  .option('--service', 'Install user-level launchd (macOS) or systemd (Linux) auto-start service')
  .option('--start', 'Start (or restart) Heimdall daemon after setup')
  .option('--skip-checks', 'Skip SQLite and Kerberos self-checks')
  .option('-y, --yes', 'Non-interactive mode: accept existing/default values for unflagged options')
  .action(async (opts) => {
    try {
      await runInitWizard({
        configDir: opts.configDir ? String(opts.configDir) : undefined,
        config: opts.config ? String(opts.config) : undefined,
        dataDir: opts.dataDir ? String(opts.dataDir) : undefined,
        host: opts.host ? String(opts.host) : undefined,
        port: opts.port,
        uiPort: opts.uiPort,
        captureBodies: typeof opts.captureBodies === 'boolean' ? opts.captureBodies : undefined,
        verbose: opts.verbose ? true : undefined,
        upstream: opts.upstream ? String(opts.upstream) : undefined,
        auth: opts.auth ? (String(opts.auth).toLowerCase() as UpstreamAuthMode) : undefined,
        spn: opts.spn ? String(opts.spn) : undefined,
        tokenCommand: opts.tokenCommand ? String(opts.tokenCommand) : undefined,
        bypass: opts.bypass ? String(opts.bypass) : undefined,
        extraCa: opts.extraCa ? String(opts.extraCa) : undefined,
        includeMacosKeychain: opts.includeMacosKeychain ? true : undefined,
        useSystemCa: opts.useSystemCa ? true : undefined,
        llmHosts: opts.llmHosts ? String(opts.llmHosts) : undefined,
        rules: opts.rules ? String(opts.rules) : undefined,
        trust: opts.trust ? true : undefined,
        service: opts.service ? true : undefined,
        start: opts.start ? true : undefined,
        skipChecks: opts.skipChecks ? true : undefined,
        yes: Boolean(opts.yes),
        scriptPath: currentScriptPath,
      });
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

addStartOptions(
  program
    .command('start')
    .description('Start the proxy server and web dashboard')
    .option('-d, --daemon', 'Run in the background and write PID/log files to dataDir', false),
).action(async (opts) => {
  const { overrides, configOptions } = resolveStartInputs(opts);

  if (opts.daemon) {
    const resolved = loadConfig(overrides, configOptions);
    try {
      const started = await startDaemonProcess({
        dataDir: resolved.dataDir,
        scriptPath: currentScriptPath,
        args: buildStartArgsFromOpts(opts),
        nodeArgs: resolveDaemonNodeArgs(resolved),
      });
      console.log(`heimdall started in background (PID ${started.pid})`);
      console.log(`Proxy:                  http://${resolved.host}:${resolved.proxyPort}`);
      console.log(`Dashboard:              http://${resolved.host}:${resolved.uiPort}`);
      console.log(`PID file:               ${started.pidFile}`);
      console.log(`Log file:               ${started.logFile}`);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    return;
  }

  const runtime = await startHeimdall(overrides, undefined, configOptions);
  writePidFile(runtime.config.dataDir, process.pid);

  console.log(`heimdall listening on http://${runtime.config.host}:${runtime.proxy.port}`);
  console.log(`dashboard listening on  http://${runtime.config.host}:${runtime.ui.port}`);
  console.log(`Config file:            ${configOptions.configPath || getDefaultConfigPath()}`);
  console.log(`Root CA cert:           ${runtime.proxy.ca.certPath}`);
  console.log(`CA bundle (non-Node):   ${runtime.proxy.ca.bundlePath}`);
  console.log(`SQLite DB:              ${path.join(runtime.config.dataDir, 'proxy.db')}`);
  if (runtime.config.upstreamProxy?.url) {
    console.log(
      `Upstream proxy:         ${runtime.config.upstreamProxy.url} (auth=${runtime.config.upstreamProxy.auth ?? 'none'})`,
    );
  }
  if (runtime.config.rules && runtime.config.rules.length > 0) {
    console.log(`Mock/block rules:       ${runtime.config.rules.length} configured`);
  }

  const shutdown = async () => {
    removePidFile(runtime.config.dataDir, process.pid);
    await runtime.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
});

program
  .command('stop')
  .description('Stop a running heimdall daemon')
  .option('--config <path>', 'Path to config.json (default: ~/.heimdall/config.json)')
  .option('--data-dir <path>', 'Data directory containing heimdall.pid')
  .action(async (opts) => {
    const cfg = loadConfig(
      opts.dataDir ? { dataDir: String(opts.dataDir) } : {},
      { configPath: opts.config ? String(opts.config) : undefined },
    );
    const result = await stopDaemon(cfg.dataDir);
    if (!result.stopped) {
      console.log(`heimdall is not running (checked ${path.join(cfg.dataDir, 'heimdall.pid')})`);
      return;
    }
    console.log(`heimdall stopped (PID ${result.pid}${result.forced ? ', forced SIGKILL' : ''})`);
  });

addStartOptions(
  program
    .command('restart')
    .description('Stop (if running) and restart heimdall in the background'),
).action(async (opts) => {
  const { overrides, configOptions } = resolveStartInputs(opts);
  const resolved = loadConfig(overrides, configOptions);
  const stopResult = await stopDaemon(resolved.dataDir);
  if (stopResult.stopped) {
    console.log(`Stopped previous heimdall instance (PID ${stopResult.pid})`);
  }
  const started = await startDaemonProcess({
    dataDir: resolved.dataDir,
    scriptPath: currentScriptPath,
    args: buildStartArgsFromOpts(opts),
    nodeArgs: resolveDaemonNodeArgs(resolved),
  });
  console.log(`heimdall restarted (PID ${started.pid})`);
  console.log(`Proxy:                  http://${resolved.host}:${resolved.proxyPort}`);
  console.log(`Dashboard:              http://${resolved.host}:${resolved.uiPort}`);
  console.log(`Log file:               ${started.logFile}`);
});

program
  .command('status')
  .description('Check whether heimdall is running')
  .option('--config <path>', 'Path to config.json (default: ~/.heimdall/config.json)')
  .option('--data-dir <path>', 'Data directory containing heimdall.pid')
  .action((opts) => {
    const configPath = opts.config ? String(opts.config) : undefined;
    const cfg = loadConfig(opts.dataDir ? { dataDir: String(opts.dataDir) } : {}, { configPath });
    const status = getDaemonStatus(cfg.dataDir);
    if (status.running) {
      console.log(`heimdall is running (PID ${status.pid})`);
    } else {
      console.log('heimdall is not running');
    }
    console.log(`Proxy URL:              http://${cfg.host}:${cfg.proxyPort}`);
    console.log(`Dashboard URL:          http://${cfg.host}:${cfg.uiPort}`);
    console.log(`Config file:            ${configPath || getDefaultConfigPath()}`);
    console.log(`Data dir:               ${cfg.dataDir}`);
    console.log(`Log file:               ${status.logFile}`);
    if (!status.running) {
      process.exit(1);
    }
  });

program
  .command('logs')
  .description('Show recent lines from heimdall.log')
  .option('--config <path>', 'Path to config.json (default: ~/.heimdall/config.json)')
  .option('--data-dir <path>', 'Data directory containing heimdall.log')
  .option('-n, --lines <number>', 'Number of lines to show', '50')
  .option('-f, --follow', 'Follow log output as new lines are appended', false)
  .action((opts) => {
    const cfg = loadConfig(
      opts.dataDir ? { dataDir: String(opts.dataDir) } : {},
      { configPath: opts.config ? String(opts.config) : undefined },
    );
    const logFile = getLogFilePath(cfg.dataDir);
    const tail = readLogTail(cfg.dataDir, Number(opts.lines) || 50);
    if (tail) {
      console.log(tail);
    } else if (!fs.existsSync(logFile)) {
      console.log(`No log file found at ${logFile}`);
      if (!opts.follow) return;
    }

    if (opts.follow) {
      let offset = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
      fs.watchFile(logFile, { interval: 250 }, () => {
        try {
          const stat = fs.statSync(logFile);
          if (stat.size < offset) offset = 0;
          if (stat.size > offset) {
            const fd = fs.openSync(logFile, 'r');
            const len = stat.size - offset;
            const buf = Buffer.alloc(len);
            fs.readSync(fd, buf, 0, len, offset);
            fs.closeSync(fd);
            offset = stat.size;
            process.stdout.write(buf.toString('utf8'));
          }
        } catch {
          // Ignore transient read errors while rotating/creating
        }
      });
    }
  });

program
  .command('config')
  .description('Print config, list a nested key, initialize defaults, or update config.json via key=value')
  .argument('[args...]', 'Use "list [key]" or one or more "key=value" assignments')
  .option('--init', 'Refresh config.default.json and create config.json if missing', false)
  .option('--config <path>', 'Path to config.json (default: ~/.heimdall/config.json)')
  .action((args: string[], opts) => {
    const explicitPath = opts.config ? String(opts.config) : undefined;
    const configPath = explicitPath || getDefaultConfigPath();

    if (opts.init) {
      const res = ensureConfigFiles();
      console.log(`Config dir:             ${res.configDir}`);
      console.log(`Default reference:      ${res.defaultPath}`);
      console.log(`User config:            ${res.configPath}${res.createdConfig ? ' (created)' : ' (preserved)'}`);
      return;
    }

    // `heimdall config list [key1.key2]`
    if (args.length > 0 && args[0] === 'list') {
      const effective = loadConfig({}, { configPath: explicitPath });
      const key = args[1];
      if (!key) {
        console.log(JSON.stringify(effective, null, 2));
        return;
      }
      let lookup = getConfigValueByPath(effective, key);
      if (!lookup.found && fs.existsSync(configPath)) {
        try {
          const rawFile = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
          lookup = getConfigValueByPath(rawFile, key);
        } catch {
          // Ignore malformed JSON fallback
        }
      }
      if (!lookup.found) {
        console.error(`Config key not found: ${key}`);
        process.exit(1);
      }
      if (lookup.value === null) {
        console.log('null');
      } else if (typeof lookup.value === 'object') {
        console.log(JSON.stringify(lookup.value, null, 2));
      } else {
        console.log(String(lookup.value));
      }
      return;
    }

    // `heimdall config key=value [key2=value2 ...]`
    if (args.length > 0) {
      try {
        const res = applyConfigAssignments(configPath, args, {
          isDefaultPath: !explicitPath && !process.env.HEIMDALL_CONFIG,
        });
        console.log(`Updated ${res.configPath}: ${res.updatedKeys.join(', ')}`);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
      return;
    }

    // `heimdall config` (no args)
    const effective = loadConfig({}, { configPath: explicitPath });
    console.log(
      JSON.stringify(
        {
          configDir: getConfigDir(),
          configPath,
          effective,
        },
        null,
        2,
      ),
    );
  });

program
  .command('run')
  .description('Run a command with HTTP_PROXY, HTTPS_PROXY, and CA env vars configured')
  .argument('<command...>', 'Command and arguments to execute (use -- before flags)')
  .option('--config <path>', 'Path to config.json (default: ~/.heimdall/config.json)')
  .option('-p, --port <number>', 'Proxy port')
  .action((cmdArgs: string[], opts) => {
    const configOptions = { configPath: opts.config ? String(opts.config) : undefined };
    const overrides = opts.port !== undefined ? { proxyPort: Number(opts.port) } : {};
    const config = loadConfig(overrides, configOptions);
    const ca = ensureRootCA(config.dataDir, { extraCaPath: config.upstreamProxy?.caFile });
    const proxyUrl = `http://${config.host}:${config.proxyPort}`;
    const nodeExtraCa = config.upstreamProxy?.caFile ? ca.bundlePath : ca.certPath;

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      http_proxy: proxyUrl,
      https_proxy: proxyUrl,
      NO_PROXY: buildNoProxyValue(config, process.env.NO_PROXY),
      // Use merged ca-bundle.pem when a corporate CA is configured so Node trusts both Heimdall and internal CAs
      NODE_EXTRA_CA_CERTS: nodeExtraCa,
      SSL_CERT_FILE: ca.bundlePath,
      REQUESTS_CA_BUNDLE: ca.bundlePath,
    };

    const [cmd, ...args] = cmdArgs;
    const child = spawn(cmd, args, {
      stdio: 'inherit',
      env: childEnv,
    });

    child.on('exit', (code, signal) => {
      if (signal) {
        process.kill(process.pid, signal);
        return;
      }
      process.exit(code ?? 0);
    });
  });

program
  .command('env')
  .description('Print shell exports for reverse-proxy and forward-proxy modes')
  .option('--config <path>', 'Path to config.json (default: ~/.heimdall/config.json)')
  .option('-p, --port <number>', 'Proxy port')
  .action((opts) => {
    const configOptions = { configPath: opts.config ? String(opts.config) : undefined };
    const overrides = opts.port !== undefined ? { proxyPort: Number(opts.port) } : {};
    const config = loadConfig(overrides, configOptions);
    const ca = ensureRootCA(config.dataDir, { extraCaPath: config.upstreamProxy?.caFile });
    const base = `http://${config.host}:${config.proxyPort}`;
    const noProxy = buildNoProxyValue(config);
    const nodeExtraCa = config.upstreamProxy?.caFile ? ca.bundlePath : ca.certPath;

    console.log('# --- Option A: Reverse Proxy (Zero TLS Setup) ---');
    console.log(`export OPENAI_BASE_URL="${base}/openai/v1"`);
    console.log(`export ANTHROPIC_BASE_URL="${base}/anthropic"`);
    console.log(`export GEMINI_API_BASE_URL="${base}/gemini"`);
    console.log('');
    console.log('# --- Option B: Selective MITM Forward Proxy ---');
    console.log(`export HTTP_PROXY="${base}"`);
    console.log(`export HTTPS_PROXY="${base}"`);
    console.log(`export NO_PROXY="${noProxy}"`);
    console.log(`export NODE_EXTRA_CA_CERTS="${nodeExtraCa}"`);
    console.log(`export SSL_CERT_FILE="${ca.bundlePath}"`);
    console.log(`export REQUESTS_CA_BUNDLE="${ca.bundlePath}"`);
  });

program
  .command('stats')
  .description('Show token & metadata summary from SQLite')
  .option('--since <duration>', 'Time window (e.g. 1h, 24h, 7d, all)', '24h')
  .option('--by <group>', 'Group by model | client | provider | tag | conv', 'model')
  .action((opts) => {
    const config = loadConfig();
    const dbPath = path.join(config.dataDir, 'proxy.db');
    const db = new HeimdallDB(dbPath, true);
    try {
      const durMs = parseDurationMs(opts.since);
      const sinceMs = durMs > 0 ? Date.now() - durMs : 0;
      const overall = db.getOverallStats(sinceMs);
      const groupBy =
        opts.by === 'client'
          ? 'client_hint'
          : opts.by === 'provider'
            ? 'provider'
            : opts.by === 'tag'
              ? 'conv_tag'
              : opts.by === 'conv'
                ? 'conv_id'
                : 'model';
      const rows = db.getSummaryStats(groupBy, sinceMs);

      console.log(
        `Requests: ${overall.total_requests} | Total Tokens: ${overall.total_tokens} (In: ${overall.input_tokens}, Out: ${overall.output_tokens}, Cached: ${overall.cache_read_tokens}, Reasoning: ${overall.reasoning_tokens}) | Avg TTFT: ${overall.avg_ttft_ms ?? '—'}ms`,
      );
      if (rows.length > 0) {
        console.table(
          rows.map((r) => ({
            [opts.by]: r.group_key,
            reqs: r.requests,
            input: r.input_tokens,
            output: r.output_tokens,
            cached: r.cache_read_tokens,
            reasoning: r.reasoning_tokens,
            total: r.total_tokens,
            avg_ttft_ms: r.avg_ttft_ms ?? '—',
          })),
        );
      } else {
        console.log('No requests recorded in this window.');
      }
    } finally {
      db.close();
    }
  });

program
  .command('link-convs')
  .description('Deterministically assign UUIDv7 conv_id values using request_refs prefix matching')
  .option('--relink', 'Clear existing conv_id values and re-run across all requests', false)
  .option('--dry-run', 'Compute grouping counts without modifying the database', false)
  .option('--window-hours <hours>', 'Max gap in hours for matching active conversations', '24')
  .action((opts) => {
    const config = loadConfig();
    const dbPath = path.join(config.dataDir, 'proxy.db');
    const db = new HeimdallDB(dbPath, Boolean(opts.dryRun));
    try {
      const hours = Number(opts.windowHours);
      const windowMs =
        Number.isFinite(hours) && hours > 0 ? hours * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
      const result = linkConversations(db, {
        relink: Boolean(opts.relink),
        dryRun: Boolean(opts.dryRun),
        windowMs,
      });
      const prefix = opts.dryRun ? '[dry-run] ' : '';
      console.log(
        `${prefix}Processed: ${result.processed} | New conversations: ${result.newConvs} | Linked turns: ${result.linkedConvs} | Skipped: ${result.skipped}`,
      );
    } finally {
      db.close();
    }
  });

program
  .command('context')
  .description('Extract full conversation context on demand from stored raw request_refs/response_refs')
  .argument('<requestId>', 'Request ID (UUIDv7)')
  .option('--no-response', 'Skip extracting assistant_text from response_refs')
  .option('--json', 'Print full JSON object instead of formatted text', false)
  .action((requestId: string, opts) => {
    const config = loadConfig();
    const dbPath = path.join(config.dataDir, 'proxy.db');
    const db = new HeimdallDB(dbPath, true);
    try {
      const ctx = db.getEntireContext(requestId, { includeResponse: Boolean(opts.response) });
      if (!ctx) {
        console.error(`No raw request context found for ${requestId}`);
        process.exit(1);
      }
      if (opts.json) {
        console.log(JSON.stringify(ctx, null, 2));
        return;
      }
      if (ctx.context_text) {
        console.log(ctx.context_text);
      }
      if (ctx.assistant_text) {
        console.log('\n[assistant]\n' + ctx.assistant_text);
      }
    } finally {
      db.close();
    }
  });

program
  .command('storage-stats')
  .description('Show deduplicated chunk and .pack storage statistics')
  .action(() => {
    const config = loadConfig();
    const dbPath = path.join(config.dataDir, 'proxy.db');
    const db = new HeimdallDB(dbPath, true);
    try {
      const s = db.getStorageStats();
      const fmt = (n: number) => `${(n / 1024).toFixed(1)} KB (${n.toLocaleString()} B)`;
      const ratio = s.stored_bytes > 0 ? (s.total_raw_bytes / s.stored_bytes).toFixed(2) : 'n/a';
      console.log(`Chunks:          ${s.total_chunks} total (${s.loose_chunks} loose, ${s.packed_chunks} packed)`);
      console.log(`Packs:           ${s.pack_count}`);
      console.log(`Requests w/refs: ${s.requests_with_refs} (${s.total_refs} refs, manifest ${fmt(s.manifest_bytes)})`);
      console.log(`Unique raw text: ${fmt(s.total_raw_bytes)}`);
      console.log(`Loose stored:    ${fmt(s.loose_compressed_bytes)}`);
      console.log(`Pack stored:     ${fmt(s.pack_compressed_bytes)} (from ${fmt(s.pack_raw_bytes)} raw)`);
      console.log(`Total stored:    ${fmt(s.stored_bytes)} (compression vs unique raw: ${ratio}x)`);
      if (s.legacy_inline_rows > 0) {
        console.log(`Legacy inline:   ${s.legacy_inline_rows} rows, ${fmt(s.legacy_inline_bytes)}`);
      }
    } finally {
      db.close();
    }
  });

program
  .command('migrate-text')
  .description('Backfill legacy inline prompt_text/first_prompt_text/context_text into chunk store')
  .option('--clear-legacy', 'Set legacy inline text columns to NULL after migration', false)
  .option('--vacuum', 'Run SQLite VACUUM after migration to shrink proxy.db', false)
  .option('--dry-run', 'Count rows to migrate without modifying the database', false)
  .action((opts) => {
    const config = loadConfig();
    const dbPath = path.join(config.dataDir, 'proxy.db');
    const db = new HeimdallDB(dbPath, Boolean(opts.dryRun));
    try {
      const res = db.migrateLegacyText({
        clearLegacy: Boolean(opts.clearLegacy),
        vacuum: Boolean(opts.vacuum),
        dryRun: Boolean(opts.dryRun),
      });
      const prefix = res.dry_run ? '[dry-run] ' : '';
      console.log(
        `${prefix}Migrated rows: ${res.migrated_rows} | Cleared legacy: ${res.cleared_legacy} | Vacuumed: ${res.vacuumed}`,
      );
    } finally {
      db.close();
    }
  });

program
  .command('pack')
  .description('Compact loose chunks into framed solid-compressed .pack files')
  .option('--min-age-hours <hours>', 'Only pack chunks older than N hours (0 = pack all)', '1')
  .option('--frame-kb <kb>', 'Target raw size per independent frame in KB', '512')
  .option('--codec <codec>', 'Compression codec: zstd or deflate')
  .option('--dry-run', 'Preview packing stats without writing files', false)
  .action((opts) => {
    const config = loadConfig();
    const dbPath = path.join(config.dataDir, 'proxy.db');
    const db = new HeimdallDB(dbPath, Boolean(opts.dryRun));
    try {
      const res = db.packLooseChunks({
        minAgeHours: Number(opts.minAgeHours),
        frameTargetBytes: Math.max(16, Number(opts.frameKb)) * 1024,
        codec: opts.codec === 'zstd' || opts.codec === 'deflate' ? opts.codec : undefined,
        dryRun: Boolean(opts.dryRun),
      });
      const prefix = res.dry_run ? '[dry-run] ' : '';
      const ratio = res.packed_bytes > 0 ? (res.raw_bytes / res.packed_bytes).toFixed(2) : 'n/a';
      console.log(
        `${prefix}Pack: ${res.pack_id ?? '(none)'} | codec=${res.codec} | chunks=${res.chunks_packed} | frames=${res.frames_written} | ${res.raw_bytes} B -> ${res.packed_bytes} B (${ratio}x)`,
      );
    } finally {
      db.close();
    }
  });

program
  .command('search')
  .description('Search across unique compressed text chunks and print matching requests')
  .argument('<query>', 'Substring to search for')
  .option('-i, --ignore-case', 'Case-insensitive search (default)', true)
  .option('-s, --case-sensitive', 'Case-sensitive search', false)
  .option('-n, --limit <count>', 'Maximum matching requests to display', '20')
  .action((query: string, opts) => {
    const config = loadConfig();
    const dbPath = path.join(config.dataDir, 'proxy.db');
    const db = new HeimdallDB(dbPath, true);
    try {
      const hits = db.searchText(query, {
        caseSensitive: Boolean(opts.caseSensitive),
        limit: Number(opts.limit),
      });
      if (hits.length === 0) {
        console.log('No matches found.');
        return;
      }
      for (const h of hits) {
        const ts = new Date(h.timestamp).toISOString();
        console.log(`${h.request_id}  ${ts}  [${h.fields.join(',')}]  ${h.model ?? ''}  (${h.client_hint})`);
        console.log(`  ${h.snippet}`);
      }
      console.log(`\n${hits.length} matching request(s).`);
    } finally {
      db.close();
    }
  });

program
  .command('gc')
  .description('Remove unreachable loose chunks and optionally prune aged text refs')
  .option('--prune-older-than <days>', 'Clear text refs on requests older than N days (keeps token stats)')
  .option('--dry-run', 'Report what would be deleted without modifying the database', false)
  .action((opts) => {
    const config = loadConfig();
    const dbPath = path.join(config.dataDir, 'proxy.db');
    const db = new HeimdallDB(dbPath, Boolean(opts.dryRun));
    try {
      const pruneDays = opts.pruneOlderThan !== undefined ? Number(opts.pruneOlderThan) : undefined;
      const res = db.gcChunks({
        pruneOlderThanDays: pruneDays,
        dryRun: Boolean(opts.dryRun),
      });
      const prefix = res.dry_run ? '[dry-run] ' : '';
      console.log(
        `${prefix}Pruned requests: ${res.pruned_requests} | Reachable chunks: ${res.reachable_chunks} | Deleted loose: ${res.deleted_loose_chunks} (${res.reclaimed_loose_bytes} B) | Unreachable packed: ${res.unreachable_packed_chunks}`,
      );
    } finally {
      db.close();
    }
  });

program
  .command('trust')
  .description('Print instructions or install the local Root CA into macOS login keychain')
  .option('--macos-keychain', 'Add CA to macOS login keychain without sudo', false)
  .action((opts) => {
    const config = loadConfig();
    const ca = ensureRootCA(config.dataDir, { extraCaPath: config.upstreamProxy?.caFile });
    if (opts.macosKeychain) {
      if (process.platform !== 'darwin') {
        console.error('--macos-keychain is only supported on macOS.');
        process.exit(1);
      }
      const loginKeychain = path.join(os.homedir(), 'Library/Keychains/login.keychain-db');
      execFileSync(
        'security',
        ['add-trusted-cert', '-d', '-r', 'trustRoot', '-k', loginKeychain, ca.certPath],
        { stdio: 'inherit' },
      );
      console.log(`Trusted ${ca.certPath} in macOS login keychain.`);
      return;
    }

    console.log(`Local Root CA: ${ca.certPath}`);
    console.log(`Combined CA bundle: ${ca.bundlePath}`);
    console.log('');
    console.log('To trust in macOS login keychain (for VS Code / Electron / Antigravity):');
    console.log('  heimdall trust --macos-keychain');
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err);
  process.exit(1);
});
