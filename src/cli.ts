#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { loadConfig } from './config.js';
import { HeimdallDB } from './db/sqlite.js';
import { linkConversations } from './etl/link-convs.js';
import { startHeimdall } from './index.js';
import { ensureRootCA } from './tls/ca.js';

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

program
  .command('start')
  .description('Start the proxy server and web dashboard')
  .option('-p, --port <number>', 'Proxy listener port', '8787')
  .option('--ui-port <number>', 'Web dashboard port', '8788')
  .option('--capture-bodies', 'Persist raw request/response bodies to chunk store (default: true)', true)
  .option('--no-capture-bodies', 'Disable persisting raw request/response bodies')
  .option('-v, --verbose', 'Log CONNECT tunnels, MITM handshakes, and tracked requests', false)
  .action(async (opts) => {
    const runtime = await startHeimdall({
      proxyPort: Number(opts.port),
      uiPort: Number(opts.uiPort),
      captureBodies: Boolean(opts.captureBodies),
      verbose: Boolean(opts.verbose),
    });

    console.log(`heimdall listening on http://${runtime.config.host}:${runtime.proxy.port}`);
    console.log(`dashboard listening on  http://${runtime.config.host}:${runtime.ui.port}`);
    console.log(`Root CA cert:           ${runtime.proxy.ca.certPath}`);
    console.log(`CA bundle (non-Node):   ${runtime.proxy.ca.bundlePath}`);
    console.log(`SQLite DB:              ${path.join(runtime.config.dataDir, 'proxy.db')}`);

    const shutdown = async () => {
      await runtime.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });

program
  .command('run')
  .description('Run a command with HTTP_PROXY, HTTPS_PROXY, and CA env vars configured')
  .argument('<command...>', 'Command and arguments to execute (use -- before flags)')
  .option('-p, --port <number>', 'Proxy port', '8787')
  .action((cmdArgs: string[], opts) => {
    const config = loadConfig({ proxyPort: Number(opts.port) });
    const ca = ensureRootCA(config.dataDir);
    const proxyUrl = `http://${config.host}:${config.proxyPort}`;

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      http_proxy: proxyUrl,
      https_proxy: proxyUrl,
      NO_PROXY: process.env.NO_PROXY
        ? `${process.env.NO_PROXY},127.0.0.1,localhost`
        : '127.0.0.1,localhost',
      // Prefer NODE_EXTRA_CA_CERTS for Node runtimes; use combined ca-bundle.pem for SSL_CERT_FILE/REQUESTS_CA_BUNDLE
      NODE_EXTRA_CA_CERTS: ca.certPath,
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
  .option('-p, --port <number>', 'Proxy port', '8787')
  .action((opts) => {
    const config = loadConfig({ proxyPort: Number(opts.port) });
    const ca = ensureRootCA(config.dataDir);
    const base = `http://${config.host}:${config.proxyPort}`;

    console.log('# --- Option A: Reverse Proxy (Zero TLS Setup) ---');
    console.log(`export OPENAI_BASE_URL="${base}/openai/v1"`);
    console.log(`export ANTHROPIC_BASE_URL="${base}/anthropic"`);
    console.log(`export GEMINI_API_BASE_URL="${base}/gemini"`);
    console.log('');
    console.log('# --- Option B: Selective MITM Forward Proxy ---');
    console.log(`export HTTP_PROXY="${base}"`);
    console.log(`export HTTPS_PROXY="${base}"`);
    console.log(`export NO_PROXY="127.0.0.1,localhost"`);
    console.log(`export NODE_EXTRA_CA_CERTS="${ca.certPath}"`);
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
    const ca = ensureRootCA(config.dataDir);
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
