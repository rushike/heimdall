import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { TrackedEvent } from '../parsers/types.js';
import {
  TextStore,
  serializeRefs,
  type GcResult,
  type PackResult,
  type SearchHit,
  type StorageStats,
} from '../storage/text-store.js';
import type { CompressionCodec } from '../storage/codec.js';
import { DEFAULT_CDC_THRESHOLD_BYTES } from '../config.js';
import { getEntireContext as extractEntireContext, type EntireContextResult } from '../parsers/context.js';

export interface SummaryRow {
  group_key: string;
  title?: string | null;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  avg_latency_ms: number;
  avg_ttft_ms: number | null;
}

export interface TimeSeriesPoint {
  bucket_ts: number;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
}

export function resolveAutoBucketMs(spanMs: number): number {
  const SEC = 1000;
  const MIN = 60 * SEC;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  if (spanMs <= 5 * MIN) return 10 * SEC;
  if (spanMs <= 30 * MIN) return 30 * SEC;
  if (spanMs <= 2 * HOUR) return 2 * MIN;
  if (spanMs <= 8 * HOUR) return 10 * MIN;
  if (spanMs <= 36 * HOUR) return 30 * MIN;
  if (spanMs <= 8 * DAY) return 3 * HOUR;
  if (spanMs <= 35 * DAY) return DAY;
  return 7 * DAY;
}

export interface OverallStats {
  total_requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  avg_latency_ms: number;
  avg_ttft_ms: number | null;
  error_count: number;
}

export interface RawBodiesInput {
  requestBody: Buffer | string | null;
  responseBody: Buffer | string | null;
  requestTruncated?: boolean;
  responseTruncated?: boolean;
}

export interface StoredRawBodies {
  id: string;
  provider: string;
  stream: boolean;
  requestBody: Buffer | null;
  responseBody: Buffer | null;
  requestTruncated: boolean;
  responseTruncated: boolean;
}

export interface LinkableRequest {
  id: string;
  timestamp: number;
  client_hint: string;
  provider: string;
  conv_id: string | null;
  first_prompt_hash: string | null;
  request_refs: string | null;
  is_compacted: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  context_messages_count: number | null;
}

export interface MigrateTextResult {
  migrated_rows: number;
  cleared_legacy: boolean;
  vacuumed: boolean;
  dry_run: boolean;
}

const REQUEST_LIST_COLUMNS = `
  id, timestamp, routing_mode, client_hint, provider, host, path, method,
  model, stream, conv_id, conv_tag, first_prompt_hash, is_compacted,
  status_code, latency_ms, ttft_ms,
  input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens,
  context_messages_count, context_chars, tools_count, max_tokens, temperature,
  request_bytes, response_bytes, request_truncated, response_truncated,
  stop_reason, error_message, metadata_json
`;

function toBuffer(input: Buffer | string | null | undefined): Buffer | null {
  if (input === null || input === undefined) return null;
  if (Buffer.isBuffer(input)) return input.length > 0 ? input : null;
  return input.length > 0 ? Buffer.from(input, 'utf8') : null;
}

export class HeimdallDB {
  private readonly db: Database.Database;
  private readonly textStore: TextStore;
  private readonly cdcThresholdBytes: number;
  private readonly responseCdcThresholdBytes: number;
  private insertEventTransaction:
    | ((event: TrackedEvent, bodies?: RawBodiesInput) => void)
    | null = null;

  constructor(
    dbPath: string,
    readonlyMode = false,
    opts?: {
      packsDir?: string | null;
      codec?: CompressionCodec;
      cdcThresholdBytes?: number;
      responseCdcThresholdBytes?: number;
    },
  ) {
    this.cdcThresholdBytes = opts?.cdcThresholdBytes ?? DEFAULT_CDC_THRESHOLD_BYTES;
    this.responseCdcThresholdBytes = opts?.responseCdcThresholdBytes ?? this.cdcThresholdBytes;
    if (!readonlyMode && dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath, readonlyMode ? { readonly: true } : undefined);
    this.db.pragma('busy_timeout = 5000');

    const packsDir =
      opts?.packsDir !== undefined
        ? opts.packsDir
        : dbPath !== ':memory:'
          ? path.join(path.dirname(dbPath), 'packs')
          : null;

    if (!readonlyMode) {
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = NORMAL');
      this.initSchema();
    }

    this.textStore = new TextStore(this.db, {
      packsDir,
      codec: opts?.codec,
      readonlyMode,
    });

    if (!readonlyMode) {
      this.prepareInsertStatements();
    }
  }

  private prepareInsertStatements(): void {
    const insertReq = this.db.prepare(`
      INSERT INTO requests (
        id, timestamp, routing_mode, client_hint, provider, host, path, method,
        model, stream, conv_id, conv_tag, prompt_text, first_prompt_text, first_prompt_hash, context_text,
        prompt_refs, first_prompt_refs, context_refs, request_refs, response_refs,
        request_truncated, response_truncated, is_compacted,
        status_code, latency_ms, ttft_ms,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens,
        context_messages_count, context_chars, tools_count, max_tokens, temperature,
        request_bytes, response_bytes, stop_reason, error_message, metadata_json
      ) VALUES (
        @id, @timestamp, @routing_mode, @client_hint, @provider, @host, @path, @method,
        @model, @stream, @conv_id, @conv_tag, NULL, NULL, @first_prompt_hash, NULL,
        @prompt_refs, @first_prompt_refs, NULL, @request_refs, @response_refs,
        @request_truncated, @response_truncated, @is_compacted,
        @status_code, @latency_ms, @ttft_ms,
        @input_tokens, @output_tokens, @cache_read_tokens, @cache_write_tokens, @reasoning_tokens, @total_tokens,
        @context_messages_count, @context_chars, @tools_count, @max_tokens, @temperature,
        @request_bytes, @response_bytes, @stop_reason, @error_message, @metadata_json
      )
    `);

    this.insertEventTransaction = this.db.transaction(
      (event: TrackedEvent, bodies?: RawBodiesInput) => {
        const promptRefs = serializeRefs(this.textStore.putText(event.prompt_text, event.timestamp));
        const firstPromptRefs = serializeRefs(
          this.textStore.putText(event.first_prompt_text, event.timestamp),
        );
        const reqBuf = toBuffer(bodies?.requestBody);
        const resBuf = toBuffer(bodies?.responseBody);
        const requestRefs = serializeRefs(
          this.textStore.putBuffer(reqBuf, event.timestamp, {
            jsonArraySplit: true,
            cdcOpts: { thresholdBytes: this.cdcThresholdBytes },
          }),
        );
        const responseRefs = serializeRefs(
          this.textStore.putBuffer(resBuf, event.timestamp, {
            jsonArraySplit: false,
            cdcOpts: { thresholdBytes: this.responseCdcThresholdBytes },
          }),
        );

        insertReq.run({
          ...event,
          stream: event.stream ? 1 : 0,
          conv_id: event.conv_id ?? null,
          first_prompt_hash: event.first_prompt_hash ?? null,
          prompt_refs: promptRefs,
          first_prompt_refs: firstPromptRefs,
          request_refs: requestRefs,
          response_refs: responseRefs,
          request_truncated: bodies?.requestTruncated ? 1 : 0,
          response_truncated: bodies?.responseTruncated ? 1 : 0,
          is_compacted: event.is_compacted ? 1 : 0,
          metadata_json: event.metadata_json ?? null,
        });
      },
    );
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        routing_mode TEXT NOT NULL,
        client_hint TEXT NOT NULL,
        provider TEXT NOT NULL,
        host TEXT NOT NULL,
        path TEXT NOT NULL,
        method TEXT NOT NULL,
        model TEXT,
        stream INTEGER NOT NULL,
        conv_id TEXT,
        conv_tag TEXT,
        prompt_text TEXT,
        first_prompt_text TEXT,
        first_prompt_hash TEXT,
        context_text TEXT,
        prompt_refs TEXT,
        first_prompt_refs TEXT,
        context_refs TEXT,
        request_refs TEXT,
        response_refs TEXT,
        request_truncated INTEGER DEFAULT 0,
        response_truncated INTEGER DEFAULT 0,
        is_compacted INTEGER DEFAULT 0,
        status_code INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL,
        ttft_ms INTEGER,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cache_read_tokens INTEGER,
        cache_write_tokens INTEGER,
        reasoning_tokens INTEGER,
        total_tokens INTEGER,
        context_messages_count INTEGER,
        context_chars INTEGER,
        tools_count INTEGER,
        max_tokens INTEGER,
        temperature REAL,
        request_bytes INTEGER NOT NULL,
        response_bytes INTEGER NOT NULL,
        stop_reason TEXT,
        error_message TEXT,
        metadata_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_requests_timestamp ON requests(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_requests_provider ON requests(provider);
      CREATE INDEX IF NOT EXISTS idx_requests_model ON requests(model);
      CREATE INDEX IF NOT EXISTS idx_requests_client ON requests(client_hint);
    `);

    const cols = this.db.prepare('PRAGMA table_info(requests)').all() as Array<{ name: string }>;
    const hasCol = (name: string) => cols.some((c) => c.name === name);
    if (!hasCol('conv_tag')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN conv_tag TEXT');
    }
    if (!hasCol('conv_id')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN conv_id TEXT');
    }
    if (!hasCol('prompt_text')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN prompt_text TEXT');
    }
    if (!hasCol('first_prompt_text')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN first_prompt_text TEXT');
    }
    if (!hasCol('first_prompt_hash')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN first_prompt_hash TEXT');
    }
    if (!hasCol('context_text')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN context_text TEXT');
    }
    if (!hasCol('prompt_refs')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN prompt_refs TEXT');
    }
    if (!hasCol('first_prompt_refs')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN first_prompt_refs TEXT');
    }
    if (!hasCol('context_refs')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN context_refs TEXT');
    }
    if (!hasCol('request_refs')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN request_refs TEXT');
    }
    if (!hasCol('response_refs')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN response_refs TEXT');
    }
    if (!hasCol('request_truncated')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN request_truncated INTEGER DEFAULT 0');
    }
    if (!hasCol('response_truncated')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN response_truncated INTEGER DEFAULT 0');
    }
    if (!hasCol('is_compacted')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN is_compacted INTEGER DEFAULT 0');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_requests_conv_tag ON requests(conv_tag)');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_requests_conv_id ON requests(conv_id)');
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_requests_first_prompt_hash ON requests(first_prompt_hash)',
    );

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS text_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hash TEXT NOT NULL UNIQUE,
        raw_bytes INTEGER NOT NULL,
        codec TEXT,
        data BLOB,
        pack_id TEXT,
        frame_idx INTEGER,
        frame_offset INTEGER,
        frame_len INTEGER,
        first_seen INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_text_chunks_loose
        ON text_chunks(first_seen) WHERE pack_id IS NULL;
      CREATE INDEX IF NOT EXISTS idx_text_chunks_pack
        ON text_chunks(pack_id) WHERE pack_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS context_packs (
        pack_id TEXT PRIMARY KEY,
        codec TEXT NOT NULL,
        chunk_count INTEGER NOT NULL,
        raw_bytes INTEGER NOT NULL,
        packed_bytes INTEGER NOT NULL,
        frames_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS payloads (
        request_id TEXT PRIMARY KEY,
        request_body TEXT,
        response_body TEXT,
        FOREIGN KEY (request_id) REFERENCES requests(id) ON DELETE CASCADE
      );
    `);
  }

  insertEvent(event: TrackedEvent, bodies?: RawBodiesInput): void {
    if (!this.insertEventTransaction) {
      throw new Error('Cannot insert events into a read-only database');
    }
    this.insertEventTransaction(event, bodies);
  }

  getOverallStats(sinceMs = 0): OverallStats {
    const row = this.db
      .prepare(
        `
      SELECT
        COUNT(*) AS total_requests,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(ROUND(AVG(latency_ms)), 0) AS avg_latency_ms,
        ROUND(AVG(ttft_ms)) AS avg_ttft_ms,
        SUM(CASE WHEN status_code >= 400 OR error_message IS NOT NULL THEN 1 ELSE 0 END) AS error_count
      FROM requests
      WHERE timestamp >= ?
    `,
      )
      .get(sinceMs) as OverallStats;

    return row;
  }

  getSummaryStats(
    groupBy: 'model' | 'client_hint' | 'provider' | 'conv_tag' | 'conv_id' = 'model',
    sinceMs = 0,
  ): SummaryRow[] {
    const col =
      groupBy === 'client_hint'
        ? 'client_hint'
        : groupBy === 'provider'
          ? 'provider'
          : groupBy === 'conv_tag'
            ? "COALESCE(conv_tag, '(untagged)')"
            : groupBy === 'conv_id'
              ? "COALESCE(conv_id, '(unlinked)')"
              : "COALESCE(model, '(unknown)')";

    return this.db
      .prepare(
        `
      SELECT
        ${col} AS group_key,
        COUNT(*) AS requests,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(ROUND(AVG(latency_ms)), 0) AS avg_latency_ms,
        ROUND(AVG(ttft_ms)) AS avg_ttft_ms
      FROM requests
      WHERE timestamp >= ?
      GROUP BY group_key
      ORDER BY total_tokens DESC, requests DESC
    `,
      )
      .all(sinceMs) as SummaryRow[];
  }

  getTimeSeries(
    opts: {
      sinceMs?: number;
      bucketMs?: number;
      model?: string;
      client?: string;
    } = {},
  ): { sinceMs: number; bucketMs: number; points: TimeSeriesPoint[] } {
    const sinceMs = Math.max(0, Math.floor(opts.sinceMs ?? 0));
    const now = Date.now();
    let spanMs = sinceMs > 0 ? Math.max(now - sinceMs, 1000) : 0;

    if (spanMs <= 0) {
      const minRow = this.db
        .prepare('SELECT MIN(timestamp) AS min_ts FROM requests')
        .get() as { min_ts: number | null };
      spanMs = minRow.min_ts ? Math.max(now - minRow.min_ts, 60_000) : 24 * 3_600_000;
    }

    const bucketMs =
      opts.bucketMs && Number.isFinite(opts.bucketMs) && opts.bucketMs >= 1000
        ? Math.floor(opts.bucketMs)
        : resolveAutoBucketMs(spanMs);

    const clauses = ['timestamp >= ?'];
    const params: unknown[] = [sinceMs];
    if (opts.model) {
      clauses.push('model = ?');
      params.push(opts.model);
    }
    if (opts.client) {
      clauses.push('client_hint = ?');
      params.push(opts.client);
    }

    const rawPoints = this.db
      .prepare(
        `
      SELECT
        (CAST(timestamp AS INTEGER) / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS bucket_ts,
        COUNT(*) AS requests,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens
      FROM requests
      WHERE ${clauses.join(' AND ')}
      GROUP BY bucket_ts
      ORDER BY bucket_ts ASC
    `,
      )
      .all(bucketMs, bucketMs, ...params) as TimeSeriesPoint[];

    const MAX_FILLED_BUCKETS = 500;
    let points = rawPoints;

    if (rawPoints.length > 0) {
      const startBucket =
        sinceMs > 0 ? Math.floor(sinceMs / bucketMs) * bucketMs : rawPoints[0].bucket_ts;
      const lastDataBucket = rawPoints[rawPoints.length - 1].bucket_ts;
      const endBucket = Math.max(Math.floor(now / bucketMs) * bucketMs, lastDataBucket);
      const bucketCount = Math.floor((endBucket - startBucket) / bucketMs) + 1;

      if (bucketCount > rawPoints.length && bucketCount <= MAX_FILLED_BUCKETS) {
        const byTs = new Map<number, TimeSeriesPoint>();
        for (const p of rawPoints) byTs.set(p.bucket_ts, p);
        const filled: TimeSeriesPoint[] = [];
        for (let ts = startBucket; ts <= endBucket; ts += bucketMs) {
          filled.push(
            byTs.get(ts) ?? {
              bucket_ts: ts,
              requests: 0,
              input_tokens: 0,
              output_tokens: 0,
              cache_read_tokens: 0,
              reasoning_tokens: 0,
              total_tokens: 0,
            },
          );
        }
        points = filled;
      }
    }

    return { sinceMs, bucketMs, points };
  }

  getRecentRequests(opts: {
    limit?: number;
    provider?: string;
    model?: string;
    client?: string;
  } = {}): TrackedEvent[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (opts.provider) {
      clauses.push('provider = ?');
      params.push(opts.provider);
    }
    if (opts.model) {
      clauses.push('model = ?');
      params.push(opts.model);
    }
    if (opts.client) {
      clauses.push('client_hint = ?');
      params.push(opts.client);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 1000);
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT ${REQUEST_LIST_COLUMNS} FROM requests ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params) as Array<Omit<TrackedEvent, 'stream'> & { stream: number }>;

    return rows.map((r) => ({ ...r, stream: Boolean(r.stream) }));
  }

  getRequestById(
    id: string,
  ): (TrackedEvent & {
    request_body: string | null;
    response_body: string | null;
    request_truncated: boolean;
    response_truncated: boolean;
  }) | null {
    const reqRow = this.db.prepare('SELECT * FROM requests WHERE id = ?').get(id) as
      | (Omit<TrackedEvent, 'stream'> & {
          stream: number;
          prompt_refs?: string | null;
          first_prompt_refs?: string | null;
          context_refs?: string | null;
          request_refs?: string | null;
          response_refs?: string | null;
          request_truncated?: number | null;
          response_truncated?: number | null;
        })
      | undefined;
    if (!reqRow) return null;

    const {
      prompt_refs,
      first_prompt_refs,
      context_refs: _contextRefs,
      request_refs,
      response_refs,
      request_truncated,
      response_truncated,
      ...rest
    } = reqRow;

    const reqBuf = request_refs ? this.textStore.getBuffer(request_refs) : null;
    const resBuf = response_refs ? this.textStore.getBuffer(response_refs) : null;

    return {
      ...rest,
      stream: Boolean(rest.stream),
      prompt_text: prompt_refs ? this.textStore.getText(prompt_refs) : null,
      first_prompt_text: first_prompt_refs ? this.textStore.getText(first_prompt_refs) : null,
      context_text: null,
      request_body: reqBuf ? reqBuf.toString('utf8') : null,
      response_body: resBuf ? resBuf.toString('utf8') : null,
      request_truncated: Boolean(request_truncated),
      response_truncated: Boolean(response_truncated),
    };
  }

  getRawBodies(id: string): StoredRawBodies | null {
    const row = this.db
      .prepare(
        `SELECT id, provider, stream, request_refs, response_refs,
                COALESCE(request_truncated, 0) AS request_truncated,
                COALESCE(response_truncated, 0) AS response_truncated
         FROM requests WHERE id = ?`,
      )
      .get(id) as
      | {
          id: string;
          provider: string;
          stream: number;
          request_refs: string | null;
          response_refs: string | null;
          request_truncated: number;
          response_truncated: number;
        }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      provider: row.provider,
      stream: Boolean(row.stream),
      requestBody: row.request_refs ? this.textStore.getBuffer(row.request_refs) : null,
      responseBody: row.response_refs ? this.textStore.getBuffer(row.response_refs) : null,
      requestTruncated: Boolean(row.request_truncated),
      responseTruncated: Boolean(row.response_truncated),
    };
  }

  getEntireContext(id: string, opts?: { includeResponse?: boolean }): EntireContextResult | null {
    return extractEntireContext(this, id, opts);
  }

  migrateLegacyText(opts: { clearLegacy?: boolean; vacuum?: boolean; dryRun?: boolean } = {}): MigrateTextResult {
    const rows = this.db
      .prepare(
        `
      SELECT id, timestamp, prompt_text, first_prompt_text, context_text,
             prompt_refs, first_prompt_refs, context_refs
      FROM requests
      WHERE (prompt_text IS NOT NULL AND prompt_refs IS NULL)
         OR (first_prompt_text IS NOT NULL AND first_prompt_refs IS NULL)
         OR (context_text IS NOT NULL AND context_refs IS NULL)
      ORDER BY timestamp ASC
    `,
      )
      .all() as Array<{
      id: string;
      timestamp: number;
      prompt_text: string | null;
      first_prompt_text: string | null;
      context_text: string | null;
      prompt_refs: string | null;
      first_prompt_refs: string | null;
      context_refs: string | null;
    }>;

    if (opts.dryRun) {
      return {
        migrated_rows: rows.length,
        cleared_legacy: false,
        vacuumed: false,
        dry_run: true,
      };
    }

    const updateStmt = this.db.prepare(
      opts.clearLegacy
        ? `
          UPDATE requests
          SET prompt_refs = ?, first_prompt_refs = ?, context_refs = ?,
              prompt_text = NULL, first_prompt_text = NULL, context_text = NULL
          WHERE id = ?
        `
        : `
          UPDATE requests
          SET prompt_refs = ?, first_prompt_refs = ?, context_refs = ?
          WHERE id = ?
        `,
    );

    const tx = this.db.transaction(() => {
      for (const r of rows) {
        const promptRefs = r.prompt_refs ?? serializeRefs(this.textStore.putText(r.prompt_text, r.timestamp));
        const firstRefs =
          r.first_prompt_refs ?? serializeRefs(this.textStore.putText(r.first_prompt_text, r.timestamp));
        const ctxRefs = r.context_refs ?? serializeRefs(this.textStore.putText(r.context_text, r.timestamp));
        updateStmt.run(promptRefs, firstRefs, ctxRefs, r.id);
      }
    });
    tx();

    // If user requested --clear-legacy, also clear any rows that were already migrated earlier.
    if (opts.clearLegacy) {
      this.db.exec(`
        UPDATE requests
        SET prompt_text = NULL, first_prompt_text = NULL, context_text = NULL
        WHERE (prompt_refs IS NOT NULL AND prompt_text IS NOT NULL)
           OR (first_prompt_refs IS NOT NULL AND first_prompt_text IS NOT NULL)
           OR (context_refs IS NOT NULL AND context_text IS NOT NULL)
      `);
    }

    if (opts.vacuum) {
      this.db.exec('VACUUM');
    }

    return {
      migrated_rows: rows.length,
      cleared_legacy: Boolean(opts.clearLegacy),
      vacuumed: Boolean(opts.vacuum),
      dry_run: false,
    };
  }

  getStorageStats(): StorageStats {
    return this.textStore.getStorageStats();
  }

  packLooseChunks(opts?: {
    minAgeHours?: number;
    frameTargetBytes?: number;
    dryRun?: boolean;
    codec?: CompressionCodec;
  }): PackResult {
    return this.textStore.packLooseChunks(opts);
  }

  searchText(query: string, opts?: { caseSensitive?: boolean; limit?: number }): SearchHit[] {
    return this.textStore.searchText(query, opts);
  }

  gcChunks(opts?: { pruneOlderThanDays?: number; dryRun?: boolean }): GcResult {
    return this.textStore.gcChunks(opts);
  }

  getAllLinkableRequests(): LinkableRequest[] {
    return this.db
      .prepare(
        `
      SELECT
        id, timestamp, client_hint, provider, conv_id,
        first_prompt_hash, request_refs, COALESCE(is_compacted, 0) AS is_compacted,
        input_tokens, output_tokens, cache_read_tokens, context_messages_count
      FROM requests
      ORDER BY id ASC
    `,
      )
      .all() as LinkableRequest[];
  }

  getUnlinkedRequests(): LinkableRequest[] {
    return this.db
      .prepare(
        `
      SELECT
        id, timestamp, client_hint, provider, conv_id,
        first_prompt_hash, request_refs, COALESCE(is_compacted, 0) AS is_compacted,
        input_tokens, output_tokens, cache_read_tokens, context_messages_count
      FROM requests
      WHERE conv_id IS NULL
      ORDER BY id ASC
    `,
      )
      .all() as LinkableRequest[];
  }

  getRecentLinkedHeads(sinceMs: number): LinkableRequest[] {
    return this.db
      .prepare(
        `
      SELECT
        id, timestamp, client_hint, provider, conv_id,
        first_prompt_hash, request_refs, COALESCE(is_compacted, 0) AS is_compacted,
        input_tokens, output_tokens, cache_read_tokens, context_messages_count
      FROM requests
      WHERE conv_id IS NOT NULL AND timestamp >= ?
      ORDER BY id ASC
    `,
      )
      .all(sinceMs) as LinkableRequest[];
  }

  updateRequestConvIds(updates: Array<{ id: string; conv_id: string }>): void {
    if (updates.length === 0) return;
    const stmt = this.db.prepare('UPDATE requests SET conv_id = ? WHERE id = ?');
    const tx = this.db.transaction((rows: Array<{ id: string; conv_id: string }>) => {
      for (const row of rows) stmt.run(row.conv_id, row.id);
    });
    tx(updates);
  }

  clearAllConvIds(): void {
    this.db.exec('UPDATE requests SET conv_id = NULL');
  }

  close(): void {
    this.db.close();
  }
}
