import fs from 'node:fs';
import path from 'node:path';
import { openSqliteDatabase, type SqliteDatabase } from './driver.js';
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
import { computeTurnDelta, extractReasoningSummary, type TurnDeltaResult } from '../parsers/turns.js';
import { DEFAULT_LINK_WINDOW_MS, resolveRealtimeConvId } from '../etl/link-convs.js';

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

export interface TimelinePoint {
  timestamp: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  reasoning_tokens: number | null;
  total_tokens: number | null;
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
  reasoningSummary?: string | null;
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
  request_bytes, response_bytes, request_truncated, response_truncated, reasoning_summary_chars,
  stop_reason, error_message, metadata_json
`;

function toBuffer(input: Buffer | string | null | undefined): Buffer | null {
  if (input === null || input === undefined) return null;
  if (Buffer.isBuffer(input)) return input.length > 0 ? input : null;
  return input.length > 0 ? Buffer.from(input, 'utf8') : null;
}

export interface InsertEventOptions {
  /** Automatically assign conv_id via chunk-ID prefix matching when native conv_id is absent (default: true). */
  autoLinkConv?: boolean;
}

export class HeimdallDB {
  private readonly db: SqliteDatabase;
  private readonly textStore: TextStore;
  private readonly cdcThresholdBytes: number;
  private readonly responseCdcThresholdBytes: number;
  private insertEventTransaction:
    | ((event: TrackedEvent, bodies?: RawBodiesInput, opts?: InsertEventOptions) => void)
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
    this.db = openSqliteDatabase(dbPath, { readonly: readonlyMode });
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
        reasoning_summary_refs, reasoning_summary_chars,
        request_truncated, response_truncated, is_compacted,
        status_code, latency_ms, ttft_ms,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens,
        context_messages_count, context_chars, tools_count, max_tokens, temperature,
        request_bytes, response_bytes, stop_reason, error_message, metadata_json
      ) VALUES (
        @id, @timestamp, @routing_mode, @client_hint, @provider, @host, @path, @method,
        @model, @stream, @conv_id, @conv_tag, NULL, NULL, @first_prompt_hash, NULL,
        @prompt_refs, @first_prompt_refs, NULL, @request_refs, @response_refs,
        @reasoning_summary_refs, @reasoning_summary_chars,
        @request_truncated, @response_truncated, @is_compacted,
        @status_code, @latency_ms, @ttft_ms,
        @input_tokens, @output_tokens, @cache_read_tokens, @cache_write_tokens, @reasoning_tokens, @total_tokens,
        @context_messages_count, @context_chars, @tools_count, @max_tokens, @temperature,
        @request_bytes, @response_bytes, @stop_reason, @error_message, @metadata_json
      )
    `);

    this.insertEventTransaction = this.db.transaction(
      (event: TrackedEvent, bodies?: RawBodiesInput, opts?: InsertEventOptions) => {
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
        const reasoningSummary =
          bodies?.reasoningSummary !== undefined
            ? bodies.reasoningSummary
            : extractReasoningSummary(event.provider, resBuf, Boolean(event.stream));
        const reasoningSummaryRefs = serializeRefs(
          this.textStore.putText(reasoningSummary, event.timestamp),
        );
        const reasoningSummaryChars = reasoningSummary ? reasoningSummary.length : null;

        let resolvedConvId = event.conv_id ?? null;
        if (!resolvedConvId && opts?.autoLinkConv !== false && requestRefs) {
          const recentHeads = this.getRecentLinkedHeads(event.timestamp - DEFAULT_LINK_WINDOW_MS);
          resolvedConvId = resolveRealtimeConvId(
            {
              id: event.id,
              timestamp: event.timestamp,
              client_hint: event.client_hint,
              provider: event.provider,
              conv_id: null,
              first_prompt_hash: event.first_prompt_hash ?? null,
              request_refs: requestRefs,
              is_compacted: event.is_compacted ? 1 : 0,
              input_tokens: event.input_tokens ?? null,
              output_tokens: event.output_tokens ?? null,
              cache_read_tokens: event.cache_read_tokens ?? null,
              context_messages_count: event.context_messages_count ?? null,
            },
            recentHeads,
          );
          if (resolvedConvId) {
            event.conv_id = resolvedConvId;
          }
        }

        insertReq.run({
          id: event.id,
          timestamp: event.timestamp,
          routing_mode: event.routing_mode,
          client_hint: event.client_hint,
          provider: event.provider,
          host: event.host,
          path: event.path,
          method: event.method,
          model: event.model ?? null,
          stream: event.stream ? 1 : 0,
          conv_id: resolvedConvId,
          conv_tag: event.conv_tag ?? null,
          first_prompt_hash: event.first_prompt_hash ?? null,
          prompt_refs: promptRefs,
          first_prompt_refs: firstPromptRefs,
          request_refs: requestRefs,
          response_refs: responseRefs,
          reasoning_summary_refs: reasoningSummaryRefs,
          reasoning_summary_chars: reasoningSummaryChars,
          request_truncated: bodies?.requestTruncated ? 1 : 0,
          response_truncated: bodies?.responseTruncated ? 1 : 0,
          is_compacted: event.is_compacted ? 1 : 0,
          status_code: event.status_code,
          latency_ms: event.latency_ms,
          ttft_ms: event.ttft_ms ?? null,
          input_tokens: event.input_tokens ?? null,
          output_tokens: event.output_tokens ?? null,
          cache_read_tokens: event.cache_read_tokens ?? null,
          cache_write_tokens: event.cache_write_tokens ?? null,
          reasoning_tokens: event.reasoning_tokens ?? null,
          total_tokens: event.total_tokens ?? null,
          context_messages_count: event.context_messages_count ?? null,
          context_chars: event.context_chars ?? null,
          tools_count: event.tools_count ?? null,
          max_tokens: event.max_tokens ?? null,
          temperature: event.temperature ?? null,
          request_bytes: event.request_bytes,
          response_bytes: event.response_bytes,
          stop_reason: event.stop_reason ?? null,
          error_message: event.error_message ?? null,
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
        reasoning_summary_refs TEXT,
        reasoning_summary_chars INTEGER,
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
    if (!hasCol('reasoning_summary_refs')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN reasoning_summary_refs TEXT');
    }
    if (!hasCol('reasoning_summary_chars')) {
      this.db.exec('ALTER TABLE requests ADD COLUMN reasoning_summary_chars INTEGER');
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

  insertEvent(event: TrackedEvent, bodies?: RawBodiesInput, opts?: InsertEventOptions): void {
    if (!this.insertEventTransaction) {
      throw new Error('Cannot insert events into a read-only database');
    }
    this.insertEventTransaction(event, bodies, opts);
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

  getTimeline(
    opts: {
      sinceMs?: number;
      model?: string;
      client?: string;
    } = {},
  ): { sinceMs: number; points: TimelinePoint[] } {
    const sinceMs = Math.max(0, Math.floor(opts.sinceMs ?? 0));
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
      SELECT timestamp, input_tokens, output_tokens, cache_read_tokens, reasoning_tokens, total_tokens
      FROM requests
      WHERE ${clauses.join(' AND ')}
      ORDER BY timestamp ASC, id ASC
    `,
      )
      .all(...params) as TimelinePoint[];

    return { sinceMs, points: rawPoints };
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
    reasoning_summary: string | null;
    reasoning_summary_chars: number | null;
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
          reasoning_summary_refs?: string | null;
          reasoning_summary_chars?: number | null;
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
      reasoning_summary_refs,
      reasoning_summary_chars,
      request_truncated,
      response_truncated,
      ...rest
    } = reqRow;

    const reqBuf = request_refs ? this.textStore.getBuffer(request_refs) : null;
    const resBuf = response_refs ? this.textStore.getBuffer(response_refs) : null;
    const reasoningSummary = reasoning_summary_refs
      ? this.textStore.getText(reasoning_summary_refs)
      : null;

    return {
      ...rest,
      stream: Boolean(rest.stream),
      prompt_text: prompt_refs ? this.textStore.getText(prompt_refs) : null,
      first_prompt_text: first_prompt_refs ? this.textStore.getText(first_prompt_refs) : null,
      context_text: null,
      request_body: reqBuf ? reqBuf.toString('utf8') : null,
      response_body: resBuf ? resBuf.toString('utf8') : null,
      reasoning_summary: reasoningSummary,
      reasoning_summary_chars: reasoning_summary_chars ?? (reasoningSummary ? reasoningSummary.length : null),
      request_truncated: Boolean(request_truncated),
      response_truncated: Boolean(response_truncated),
    };
  }

  getReasoningSummary(id: string): {
    id: string;
    provider: string;
    reasoning_summary: string | null;
    chars: number;
  } | null {
    const row = this.db
      .prepare(
        `SELECT id, provider, reasoning_summary_refs, reasoning_summary_chars
         FROM requests WHERE id = ?`,
      )
      .get(id) as
      | {
          id: string;
          provider: string;
          reasoning_summary_refs: string | null;
          reasoning_summary_chars: number | null;
        }
      | undefined;
    if (!row) return null;
    const summary = row.reasoning_summary_refs
      ? this.textStore.getText(row.reasoning_summary_refs)
      : null;
    return {
      id: row.id,
      provider: row.provider,
      reasoning_summary: summary,
      chars: row.reasoning_summary_chars ?? (summary ? summary.length : 0),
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

  getPreviousRequestCandidates(
    id: string,
    opts: { windowMs?: number; limit?: number } = {},
  ): {
    matchMode: 'conv_id' | 'prefix_fallback' | 'none';
    candidates: Array<{
      id: string;
      conv_id: string | null;
      client_hint: string;
      provider: string;
      timestamp: number;
    }>;
  } {
    const curr = this.db
      .prepare('SELECT id, conv_id, client_hint, provider, timestamp FROM requests WHERE id = ?')
      .get(id) as
      | { id: string; conv_id: string | null; client_hint: string; provider: string; timestamp: number }
      | undefined;
    if (!curr) return { matchMode: 'none', candidates: [] };

    if (curr.conv_id) {
      const prev = this.db
        .prepare(
          `SELECT id, conv_id, client_hint, provider, timestamp
           FROM requests
           WHERE conv_id = ? AND id < ? AND request_refs IS NOT NULL
           ORDER BY id DESC
           LIMIT 1`,
        )
        .get(curr.conv_id, curr.id) as
        | { id: string; conv_id: string | null; client_hint: string; provider: string; timestamp: number }
        | undefined;
      if (prev) {
        return { matchMode: 'conv_id', candidates: [prev] };
      }
    }

    const windowMs = opts.windowMs ?? 2 * 60 * 60 * 1000;
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
    const sinceMs = Math.max(0, curr.timestamp - windowMs);
    const candidates = this.db
      .prepare(
        `SELECT id, conv_id, client_hint, provider, timestamp
         FROM requests
         WHERE client_hint = ? AND provider = ? AND id < ? AND timestamp >= ? AND request_refs IS NOT NULL
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(curr.client_hint, curr.provider, curr.id, sinceMs, limit) as Array<{
      id: string;
      conv_id: string | null;
      client_hint: string;
      provider: string;
      timestamp: number;
    }>;

    return {
      matchMode: candidates.length > 0 ? 'prefix_fallback' : 'none',
      candidates,
    };
  }

  getTurnDelta(id: string, opts?: { windowMs?: number; fallbackLimit?: number }): TurnDeltaResult | null {
    return computeTurnDelta(this, id, opts);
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
