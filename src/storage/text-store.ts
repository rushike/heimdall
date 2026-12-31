import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SqliteDatabase, SqliteStatement } from '../db/driver.js';
import {
  compressBuffer,
  decompressBuffer,
  getDefaultCodec,
  type CompressionCodec,
} from './codec.js';
import {
  chunkBufferFastCdc,
  chunkJsonArrayLossless,
  type FastCdcOptions,
} from './fastcdc.js';

export interface PackFrameMeta {
  offset: number;
  length: number;
  raw_bytes: number;
}

export interface StorageStats {
  total_chunks: number;
  loose_chunks: number;
  packed_chunks: number;
  total_raw_bytes: number;
  loose_compressed_bytes: number;
  pack_count: number;
  pack_raw_bytes: number;
  pack_compressed_bytes: number;
  stored_bytes: number;
  legacy_inline_rows: number;
  legacy_inline_bytes: number;
  requests_with_refs: number;
  total_refs: number;
  manifest_bytes: number;
}

export interface PackResult {
  pack_id: string | null;
  codec: CompressionCodec;
  chunks_packed: number;
  frames_written: number;
  raw_bytes: number;
  packed_bytes: number;
  dry_run: boolean;
}

export interface GcResult {
  pruned_requests: number;
  reachable_chunks: number;
  deleted_loose_chunks: number;
  reclaimed_loose_bytes: number;
  unreachable_packed_chunks: number;
  dry_run: boolean;
}

export interface SearchHit {
  request_id: string;
  timestamp: number;
  client_hint: string;
  model: string | null;
  conv_id: string | null;
  fields: string[];
  snippet: string;
}

interface ChunkRow {
  id: number;
  hash: string;
  raw_bytes: number;
  codec: CompressionCodec | null;
  data: Buffer | null;
  pack_id: string | null;
  frame_idx: number | null;
  frame_offset: number | null;
  frame_len: number | null;
  first_seen: number;
}

interface PackRow {
  pack_id: string;
  codec: CompressionCodec;
  frames_json: string;
}

export function hashChunk(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24);
}

export function serializeRefs(ids: number[] | null | undefined): string | null {
  if (!ids || ids.length === 0) return null;
  return JSON.stringify(ids);
}

export function parseRefs(raw: string | null | undefined): number[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((n): n is number => typeof n === 'number') : [];
  } catch {
    return [];
  }
}

export class TextStore {
  private readonly db: SqliteDatabase;
  private readonly packsDir: string | null;
  private readonly codec: CompressionCodec;
  private readonly hasChunkTables: boolean;
  private readonly insertChunkStmt: SqliteStatement | null = null;
  private readonly getChunkIdByHashStmt: SqliteStatement | null = null;
  private readonly getChunkByIdStmt: SqliteStatement | null = null;
  private readonly getPackStmt: SqliteStatement | null = null;

  // Bounded LRU cache for decompressed pack frames so browsing adjacent chunks is fast.
  private readonly frameCache = new Map<string, Buffer>();
  private readonly maxCachedFrames = 4;

  constructor(
    db: SqliteDatabase,
    opts: { packsDir?: string | null; codec?: CompressionCodec; readonlyMode?: boolean } = {},
  ) {
    this.db = db;
    this.packsDir = opts.packsDir ?? null;
    this.codec = opts.codec ?? getDefaultCodec();

    const tables = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('text_chunks', 'context_packs')")
      .all() as Array<{ name: string }>;
    this.hasChunkTables = tables.length === 2;

    if (this.hasChunkTables) {
      this.getChunkIdByHashStmt = this.db.prepare('SELECT id FROM text_chunks WHERE hash = ?');
      this.getChunkByIdStmt = this.db.prepare('SELECT * FROM text_chunks WHERE id = ?');
      this.getPackStmt = this.db.prepare(
        'SELECT pack_id, codec, frames_json FROM context_packs WHERE pack_id = ?',
      );

      if (!opts.readonlyMode) {
        this.insertChunkStmt = this.db.prepare(`
          INSERT OR IGNORE INTO text_chunks (hash, raw_bytes, codec, data, first_seen)
          VALUES (?, ?, ?, ?, ?)
        `);
      }
    }
  }

  private getPackPath(packId: string): string {
    if (!this.packsDir) {
      throw new Error('packsDir is not configured for TextStore');
    }
    return path.join(this.packsDir, `${packId}.pack`);
  }

  private readFrame(packId: string, frameIdx: number): Buffer {
    const cacheKey = `${packId}:${frameIdx}`;
    const cached = this.frameCache.get(cacheKey);
    if (cached) {
      // Refresh LRU order
      this.frameCache.delete(cacheKey);
      this.frameCache.set(cacheKey, cached);
      return cached;
    }

    if (!this.getPackStmt) {
      throw new Error('Chunk tables are not initialized');
    }
    const pack = this.getPackStmt.get(packId) as PackRow | undefined;
    if (!pack) {
      throw new Error(`Missing pack metadata for pack_id=${packId}`);
    }
    const frames = JSON.parse(pack.frames_json) as PackFrameMeta[];
    const frame = frames[frameIdx];
    if (!frame) {
      throw new Error(`Missing frame ${frameIdx} in pack_id=${packId}`);
    }

    const packPath = this.getPackPath(packId);
    const fd = fs.openSync(packPath, 'r');
    try {
      const compBuf = Buffer.allocUnsafe(frame.length);
      const bytesRead = fs.readSync(fd, compBuf, 0, frame.length, frame.offset);
      if (bytesRead !== frame.length) {
        throw new Error(`Short read from ${packPath} (expected ${frame.length}, got ${bytesRead})`);
      }
      const decompressed = decompressBuffer(compBuf, pack.codec);
      this.frameCache.set(cacheKey, decompressed);
      if (this.frameCache.size > this.maxCachedFrames) {
        const oldestKey = this.frameCache.keys().next().value;
        if (oldestKey !== undefined) this.frameCache.delete(oldestKey);
      }
      return decompressed;
    } finally {
      fs.closeSync(fd);
    }
  }

  private decodeChunkRow(row: ChunkRow): Buffer {
    if (row.data !== null && row.data !== undefined && row.codec) {
      return decompressBuffer(row.data, row.codec);
    }
    if (
      row.pack_id !== null &&
      row.frame_idx !== null &&
      row.frame_offset !== null &&
      row.frame_len !== null
    ) {
      const frame = this.readFrame(row.pack_id, row.frame_idx);
      return frame.subarray(row.frame_offset, row.frame_offset + row.frame_len);
    }
    throw new Error(`Chunk id=${row.id} has neither loose data nor pack pointer`);
  }

  /**
   * Splits a raw Buffer using either lossless JSON message-array splitting + FastCDC
   * (for raw request bodies) or pure FastCDC (for raw response bodies & binary data),
   * deduplicates chunks into `text_chunks`, and returns integer `chunk_id`s.
   */
  putBuffer(
    buf: Buffer | null | undefined,
    nowMs = Date.now(),
    opts: { cdcOpts?: FastCdcOptions; jsonArraySplit?: boolean } = {},
  ): number[] | null {
    if (!this.insertChunkStmt || !this.getChunkIdByHashStmt) {
      throw new Error('Cannot write chunks into a read-only database');
    }
    if (!buf || buf.length === 0) {
      return null;
    }

    const chunks = opts.jsonArraySplit
      ? chunkJsonArrayLossless(buf, opts.cdcOpts)
      : chunkBufferFastCdc(buf, opts.cdcOpts);
    const ids: number[] = [];

    for (const chunk of chunks) {
      const hash = hashChunk(chunk);
      const existing = this.getChunkIdByHashStmt.get(hash) as { id: number } | undefined;
      if (existing) {
        ids.push(existing.id);
        continue;
      }
      const compressed = compressBuffer(chunk, this.codec);
      const info = this.insertChunkStmt.run(hash, chunk.length, this.codec, compressed, nowMs);
      if (info.changes > 0) {
        ids.push(Number(info.lastInsertRowid));
      } else {
        const refetch = this.getChunkIdByHashStmt.get(hash) as { id: number };
        ids.push(refetch.id);
      }
    }

    return ids;
  }

  getBuffer(refs: number[] | string | null | undefined): Buffer | null {
    const ids = typeof refs === 'string' ? parseRefs(refs) : refs ?? [];
    if (ids.length === 0 || !this.getChunkByIdStmt) return null;

    const buffers: Buffer[] = [];
    for (const id of ids) {
      const row = this.getChunkByIdStmt.get(id) as ChunkRow | undefined;
      if (!row) continue;
      buffers.push(this.decodeChunkRow(row));
    }
    if (buffers.length === 0) return null;
    return Buffer.concat(buffers);
  }

  /**
   * UTF-8 wrapper over `putBuffer` for prompt / first_prompt text fields.
   */
  putText(text: string | null | undefined, nowMs = Date.now(), cdcOpts?: FastCdcOptions): number[] | null {
    if (text === null || text === undefined || text.length === 0) {
      return null;
    }
    return this.putBuffer(Buffer.from(text, 'utf8'), nowMs, { cdcOpts, jsonArraySplit: false });
  }

  getText(refs: number[] | string | null | undefined): string | null {
    const buf = this.getBuffer(refs);
    return buf ? buf.toString('utf8') : null;
  }

  /**
   * Compacts loose SQLite chunks into a framed, solid-compressed `.pack` file
   * on disk and clears their loose `data` BLOBs so `VACUUM` reclaims space.
   */
  packLooseChunks(
    opts: { minAgeHours?: number; frameTargetBytes?: number; dryRun?: boolean; codec?: CompressionCodec } = {},
  ): PackResult {
    const codec = opts.codec ?? this.codec;
    const minAgeMs = (opts.minAgeHours ?? 1) * 60 * 60 * 1000;
    const frameTargetBytes = opts.frameTargetBytes ?? 512 * 1024;
    const cutoff = minAgeMs <= 0 ? Number.MAX_SAFE_INTEGER : Date.now() - minAgeMs;

    const looseRows = this.db
      .prepare(
        `
      SELECT * FROM text_chunks
      WHERE pack_id IS NULL AND data IS NOT NULL AND first_seen <= ?
      ORDER BY raw_bytes ASC, first_seen ASC
    `,
      )
      .all(cutoff) as ChunkRow[];

    if (looseRows.length === 0) {
      return {
        pack_id: null,
        codec,
        chunks_packed: 0,
        frames_written: 0,
        raw_bytes: 0,
        packed_bytes: 0,
        dry_run: Boolean(opts.dryRun),
      };
    }

    // Group decompressed chunks into independent frames for bounded random read cost.
    const frames: Array<{
      items: Array<{ id: number; offset: number; len: number }>;
      buffers: Buffer[];
      rawBytes: number;
    }> = [];

    let cur = { items: [] as Array<{ id: number; offset: number; len: number }>, buffers: [] as Buffer[], rawBytes: 0 };
    let totalRawBytes = 0;

    for (const row of looseRows) {
      const raw = this.decodeChunkRow(row);
      totalRawBytes += raw.length;
      if (cur.buffers.length > 0 && cur.rawBytes + raw.length > frameTargetBytes) {
        frames.push(cur);
        cur = { items: [], buffers: [], rawBytes: 0 };
      }
      cur.items.push({ id: row.id, offset: cur.rawBytes, len: raw.length });
      cur.buffers.push(raw);
      cur.rawBytes += raw.length;
    }
    if (cur.buffers.length > 0) frames.push(cur);

    const frameMetas: PackFrameMeta[] = [];
    const compressedFrames: Buffer[] = [];
    let fileOffset = 0;

    for (const frame of frames) {
      const joined = Buffer.concat(frame.buffers);
      const comp = compressBuffer(joined, codec);
      frameMetas.push({ offset: fileOffset, length: comp.length, raw_bytes: joined.length });
      compressedFrames.push(comp);
      fileOffset += comp.length;
    }

    if (opts.dryRun) {
      return {
        pack_id: null,
        codec,
        chunks_packed: looseRows.length,
        frames_written: frames.length,
        raw_bytes: totalRawBytes,
        packed_bytes: fileOffset,
        dry_run: true,
      };
    }

    if (!this.packsDir) {
      throw new Error('packsDir is required to write .pack files');
    }
    fs.mkdirSync(this.packsDir, { recursive: true });

    const packId = `pack-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const finalPath = this.getPackPath(packId);
    const tmpPath = `${finalPath}.tmp`;

    fs.writeFileSync(tmpPath, Buffer.concat(compressedFrames));
    fs.renameSync(tmpPath, finalPath);

    const insertPack = this.db.prepare(`
      INSERT INTO context_packs (pack_id, codec, chunk_count, raw_bytes, packed_bytes, frames_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const updateChunk = this.db.prepare(`
      UPDATE text_chunks
      SET codec = NULL, data = NULL, pack_id = ?, frame_idx = ?, frame_offset = ?, frame_len = ?
      WHERE id = ?
    `);

    const tx = this.db.transaction(() => {
      insertPack.run(
        packId,
        codec,
        looseRows.length,
        totalRawBytes,
        fileOffset,
        JSON.stringify(frameMetas),
        Date.now(),
      );
      for (let frameIdx = 0; frameIdx < frames.length; frameIdx++) {
        for (const item of frames[frameIdx].items) {
          updateChunk.run(packId, frameIdx, item.offset, item.len, item.id);
        }
      }
    });
    tx();

    return {
      pack_id: packId,
      codec,
      chunks_packed: looseRows.length,
      frames_written: frames.length,
      raw_bytes: totalRawBytes,
      packed_bytes: fileOffset,
      dry_run: false,
    };
  }

  /**
   * Searches unique chunks once (decompressing each pack frame at most once),
   * then maps matched chunk IDs back to the requests that reference them.
   */
  searchText(
    query: string,
    opts: { caseSensitive?: boolean; limit?: number } = {},
  ): SearchHit[] {
    if (!query || !this.hasChunkTables) return [];
    const caseSensitive = Boolean(opts.caseSensitive);
    const needle = caseSensitive ? query : query.toLowerCase();
    const limit = Math.max(1, opts.limit ?? 50);

    const matchedChunks = new Map<number, string>();

    const allChunks = this.db
      .prepare('SELECT * FROM text_chunks ORDER BY pack_id NULLS FIRST, frame_idx ASC, id ASC')
      .all() as ChunkRow[];

    for (const row of allChunks) {
      const text = this.decodeChunkRow(row).toString('utf8');
      const hay = caseSensitive ? text : text.toLowerCase();
      const idx = hay.indexOf(needle);
      if (idx === -1) continue;
      const start = Math.max(0, idx - 40);
      const end = Math.min(text.length, idx + query.length + 80);
      const snippet = text.slice(start, end).replace(/\s+/g, ' ').trim();
      matchedChunks.set(row.id, snippet);
    }

    if (matchedChunks.size === 0) return [];

    const reqRows = this.db
      .prepare(
        `
      SELECT id, timestamp, client_hint, model, conv_id, request_refs, response_refs, prompt_refs, first_prompt_refs, reasoning_summary_refs
      FROM requests
      WHERE request_refs IS NOT NULL OR response_refs IS NOT NULL OR prompt_refs IS NOT NULL OR first_prompt_refs IS NOT NULL OR reasoning_summary_refs IS NOT NULL
      ORDER BY id DESC
    `,
      )
      .all() as Array<{
      id: string;
      timestamp: number;
      client_hint: string;
      model: string | null;
      conv_id: string | null;
      request_refs: string | null;
      response_refs: string | null;
      prompt_refs: string | null;
      first_prompt_refs: string | null;
      reasoning_summary_refs: string | null;
    }>;

    const hits: SearchHit[] = [];
    for (const r of reqRows) {
      const fields: string[] = [];
      let snippet = '';

      const checkField = (label: string, refsRaw: string | null) => {
        for (const cid of parseRefs(refsRaw)) {
          const hit = matchedChunks.get(cid);
          if (hit !== undefined) {
            fields.push(label);
            if (!snippet) snippet = hit;
            return;
          }
        }
      };

      checkField('prompt', r.prompt_refs);
      checkField('first_prompt', r.first_prompt_refs);
      checkField('request', r.request_refs);
      checkField('response', r.response_refs);
      checkField('reasoning_summary', r.reasoning_summary_refs);

      if (fields.length > 0) {
        hits.push({
          request_id: r.id,
          timestamp: r.timestamp,
          client_hint: r.client_hint,
          model: r.model,
          conv_id: r.conv_id,
          fields,
          snippet,
        });
        if (hits.length >= limit) break;
      }
    }

    return hits;
  }

  gcChunks(opts: { pruneOlderThanDays?: number; dryRun?: boolean } = {}): GcResult {
    let prunedRequests = 0;

    if (opts.pruneOlderThanDays && opts.pruneOlderThanDays > 0) {
      const cutoff = Date.now() - opts.pruneOlderThanDays * 24 * 60 * 60 * 1000;
      const countRow = this.db
        .prepare(
          `
        SELECT COUNT(*) AS c FROM requests
        WHERE timestamp < ? AND (
          request_refs IS NOT NULL OR response_refs IS NOT NULL OR
          prompt_refs IS NOT NULL OR first_prompt_refs IS NOT NULL OR
          reasoning_summary_refs IS NOT NULL
        )
      `,
        )
        .get(cutoff) as { c: number };
      prunedRequests = countRow.c;

      if (!opts.dryRun && prunedRequests > 0) {
        this.db
          .prepare(
            `
          UPDATE requests
          SET request_refs = NULL, response_refs = NULL,
              prompt_refs = NULL, first_prompt_refs = NULL,
              reasoning_summary_refs = NULL, reasoning_summary_chars = NULL
          WHERE timestamp < ?
        `,
          )
          .run(cutoff);
      }
    }

    const reachable = new Set<number>();
    const refRows = this.db
      .prepare(
        `
      SELECT request_refs, response_refs, prompt_refs, first_prompt_refs, reasoning_summary_refs FROM requests
      WHERE request_refs IS NOT NULL OR response_refs IS NOT NULL
         OR prompt_refs IS NOT NULL OR first_prompt_refs IS NOT NULL
         OR reasoning_summary_refs IS NOT NULL
    `,
      )
      .all() as Array<{
      request_refs: string | null;
      response_refs: string | null;
      prompt_refs: string | null;
      first_prompt_refs: string | null;
      reasoning_summary_refs: string | null;
    }>;

    for (const r of refRows) {
      for (const id of parseRefs(r.request_refs)) reachable.add(id);
      for (const id of parseRefs(r.response_refs)) reachable.add(id);
      for (const id of parseRefs(r.prompt_refs)) reachable.add(id);
      for (const id of parseRefs(r.first_prompt_refs)) reachable.add(id);
      for (const id of parseRefs(r.reasoning_summary_refs)) reachable.add(id);
    }

    const allChunks = this.db
      .prepare('SELECT id, pack_id, LENGTH(data) AS data_len FROM text_chunks')
      .all() as Array<{ id: number; pack_id: string | null; data_len: number | null }>;

    const looseToDelete: number[] = [];
    let reclaimedLooseBytes = 0;
    let unreachablePackedChunks = 0;

    for (const c of allChunks) {
      if (reachable.has(c.id)) continue;
      if (c.pack_id === null) {
        looseToDelete.push(c.id);
        reclaimedLooseBytes += c.data_len ?? 0;
      } else {
        unreachablePackedChunks++;
      }
    }

    if (!opts.dryRun && looseToDelete.length > 0) {
      const delStmt = this.db.prepare('DELETE FROM text_chunks WHERE id = ?');
      const tx = this.db.transaction((ids: number[]) => {
        for (const id of ids) delStmt.run(id);
      });
      tx(looseToDelete);
    }

    return {
      pruned_requests: prunedRequests,
      reachable_chunks: reachable.size,
      deleted_loose_chunks: looseToDelete.length,
      reclaimed_loose_bytes: reclaimedLooseBytes,
      unreachable_packed_chunks: unreachablePackedChunks,
      dry_run: Boolean(opts.dryRun),
    };
  }

  getStorageStats(): StorageStats {
    const legacyRow = this.db
      .prepare(
        `
      SELECT
        COUNT(*) AS legacy_inline_rows,
        COALESCE(SUM(
          COALESCE(LENGTH(CAST(context_text AS BLOB)), 0) +
          COALESCE(LENGTH(CAST(prompt_text AS BLOB)), 0) +
          COALESCE(LENGTH(CAST(first_prompt_text AS BLOB)), 0)
        ), 0) AS legacy_inline_bytes
      FROM requests
      WHERE context_text IS NOT NULL OR prompt_text IS NOT NULL OR first_prompt_text IS NOT NULL
    `,
      )
      .get() as { legacy_inline_rows: number; legacy_inline_bytes: number };

    if (!this.hasChunkTables) {
      return {
        total_chunks: 0,
        loose_chunks: 0,
        packed_chunks: 0,
        total_raw_bytes: 0,
        loose_compressed_bytes: 0,
        pack_count: 0,
        pack_raw_bytes: 0,
        pack_compressed_bytes: 0,
        stored_bytes: 0,
        ...legacyRow,
        requests_with_refs: 0,
        total_refs: 0,
        manifest_bytes: 0,
      };
    }

    const chunkRow = this.db
      .prepare(
        `
      SELECT
        COUNT(*) AS total_chunks,
        COALESCE(SUM(CASE WHEN pack_id IS NULL THEN 1 ELSE 0 END), 0) AS loose_chunks,
        COALESCE(SUM(CASE WHEN pack_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS packed_chunks,
        COALESCE(SUM(raw_bytes), 0) AS total_raw_bytes,
        COALESCE(SUM(CASE WHEN pack_id IS NULL THEN LENGTH(data) ELSE 0 END), 0) AS loose_compressed_bytes
      FROM text_chunks
    `,
      )
      .get() as {
      total_chunks: number;
      loose_chunks: number;
      packed_chunks: number;
      total_raw_bytes: number;
      loose_compressed_bytes: number;
    };

    const packRow = this.db
      .prepare(
        `
      SELECT
        COUNT(*) AS pack_count,
        COALESCE(SUM(raw_bytes), 0) AS pack_raw_bytes,
        COALESCE(SUM(packed_bytes), 0) AS pack_compressed_bytes
      FROM context_packs
    `,
      )
      .get() as { pack_count: number; pack_raw_bytes: number; pack_compressed_bytes: number };

    const refRows = this.db
      .prepare(
        `
      SELECT request_refs, response_refs, prompt_refs, first_prompt_refs, reasoning_summary_refs FROM requests
      WHERE request_refs IS NOT NULL OR response_refs IS NOT NULL
         OR prompt_refs IS NOT NULL OR first_prompt_refs IS NOT NULL
         OR reasoning_summary_refs IS NOT NULL
    `,
      )
      .all() as Array<{
      request_refs: string | null;
      response_refs: string | null;
      prompt_refs: string | null;
      first_prompt_refs: string | null;
      reasoning_summary_refs: string | null;
    }>;

    let totalRefs = 0;
    let manifestBytes = 0;
    for (const r of refRows) {
      for (const s of [
        r.request_refs,
        r.response_refs,
        r.prompt_refs,
        r.first_prompt_refs,
        r.reasoning_summary_refs,
      ]) {
        if (!s) continue;
        manifestBytes += Buffer.byteLength(s, 'utf8');
        totalRefs += parseRefs(s).length;
      }
    }

    return {
      ...chunkRow,
      ...packRow,
      stored_bytes: chunkRow.loose_compressed_bytes + packRow.pack_compressed_bytes + manifestBytes,
      ...legacyRow,
      requests_with_refs: refRows.length,
      total_refs: totalRefs,
      manifest_bytes: manifestBytes,
    };
  }
}
