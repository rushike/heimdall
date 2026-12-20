export interface FastCdcOptions {
  /** Inputs smaller than this are returned as a single chunk without splitting. */
  thresholdBytes?: number;
  /** Minimum chunk size when splitting. */
  minBytes?: number;
  /** Target average chunk size (must be a power of 2 for fast bitmasking). */
  avgBytes?: number;
  /** Maximum chunk size when splitting. */
  maxBytes?: number;
}

export const DEFAULT_FASTCDC_OPTIONS: Required<FastCdcOptions> = {
  thresholdBytes: 16 * 1024,
  minBytes: 4 * 1024,
  avgBytes: 16 * 1024,
  maxBytes: 32 * 1024,
};

// Deterministic 256-entry Gear hash table so boundaries are identical across machines/runs.
const GEAR_TABLE = new Uint32Array(256);
{
  let seed = 0x12345678;
  for (let i = 0; i < 256; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    GEAR_TABLE[i] = seed;
  }
}

/**
 * LBFS-style Content-Defined Chunking (Gear rolling hash / FastCDC).
 * - Buffers smaller than `thresholdBytes` stay intact as a single chunk.
 * - Larger buffers split on content-defined boundaries so insertions/edits
 *   near the start don't shift downstream chunk hashes.
 */
export function chunkBufferFastCdc(input: Buffer, opts: FastCdcOptions = {}): Buffer[] {
  if (input.length === 0) return [];

  const thresholdBytes = opts.thresholdBytes ?? DEFAULT_FASTCDC_OPTIONS.thresholdBytes;
  if (input.length < thresholdBytes) {
    return [input];
  }

  const minBytes = Math.max(1, opts.minBytes ?? DEFAULT_FASTCDC_OPTIONS.minBytes);
  const avgBytes = Math.max(2, opts.avgBytes ?? DEFAULT_FASTCDC_OPTIONS.avgBytes);
  const maxBytes = Math.max(minBytes, opts.maxBytes ?? DEFAULT_FASTCDC_OPTIONS.maxBytes);
  // Ensure power-of-two mask even if caller passes a non-power-of-two avgBytes
  const mask = (1 << Math.floor(Math.log2(avgBytes))) - 1;

  const chunks: Buffer[] = [];
  let start = 0;

  while (start < input.length) {
    const remaining = input.length - start;
    if (remaining <= minBytes) {
      chunks.push(input.subarray(start));
      break;
    }

    const end = Math.min(start + maxBytes, input.length);
    let i = start + minBytes;
    let fp = 0;

    while (i < end) {
      fp = (((fp << 1) + GEAR_TABLE[input[i]]) >>> 0);
      if ((fp & mask) === 0) {
        break;
      }
      i++;
    }

    chunks.push(input.subarray(start, i));
    start = i;
  }

  return chunks;
}

const JSON_ARRAY_KEYS = [
  Buffer.from('"contents"', 'utf8'),
  Buffer.from('"messages"', 'utf8'),
];

const ASCII_SPACE = 0x20;
const ASCII_TAB = 0x09;
const ASCII_LF = 0x0a;
const ASCII_CR = 0x0d;
const ASCII_COLON = 0x3a;
const ASCII_COMMA = 0x2c;
const ASCII_QUOTE = 0x22;
const ASCII_BACKSLASH = 0x5c;
const ASCII_LBRACKET = 0x5b;
const ASCII_RBRACKET = 0x5d;
const ASCII_LBRACE = 0x7b;
const ASCII_RBRACE = 0x7d;

function isJsonWhitespace(b: number): boolean {
  return b === ASCII_SPACE || b === ASCII_TAB || b === ASCII_LF || b === ASCII_CR;
}

function findMessageArrayStartByte(buf: Buffer): number {
  for (const key of JSON_ARRAY_KEYS) {
    let searchFrom = 0;
    while (searchFrom < buf.length) {
      const idx = buf.indexOf(key, searchFrom);
      if (idx === -1) break;
      let p = idx + key.length;
      while (p < buf.length && isJsonWhitespace(buf[p]!)) p++;
      if (p < buf.length && buf[p] === ASCII_COLON) {
        p++;
        while (p < buf.length && isJsonWhitespace(buf[p]!)) p++;
        if (p < buf.length && buf[p] === ASCII_LBRACKET) {
          return p;
        }
      }
      searchFrom = idx + key.length;
    }
  }
  return -1;
}

/**
 * Byte-level lossless JSON message-array splitter for raw LLM request bodies.
 * Splits top-level `"contents":[...]` or `"messages":[...]` elements at comma
 * boundaries, running FastCDC only inside individual elements >= `thresholdBytes`.
 * `Buffer.concat(chunks).equals(buf)` is always true.
 * Falls back to `chunkBufferFastCdc(buf, opts)` for non-JSON / unknown shapes.
 */
export function chunkJsonArrayLossless(buf: Buffer, opts: FastCdcOptions = {}): Buffer[] {
  if (buf.length === 0) return [];
  const arrayStart = findMessageArrayStartByte(buf);
  if (arrayStart === -1) {
    return chunkBufferFastCdc(buf, opts);
  }

  const itemRanges: Array<[number, number]> = [];
  let depth = 0;
  let inStr = false;
  let escape = false;
  let itemStart = -1;
  let closed = false;

  for (let i = arrayStart; i < buf.length; i++) {
    const b = buf[i]!;
    if (inStr) {
      if (escape) {
        escape = false;
      } else if (b === ASCII_BACKSLASH) {
        escape = true;
      } else if (b === ASCII_QUOTE) {
        inStr = false;
      }
      continue;
    }
    if (b === ASCII_QUOTE) {
      inStr = true;
      continue;
    }
    if (b === ASCII_LBRACKET || b === ASCII_LBRACE) {
      if (i === arrayStart) {
        depth = 1;
        itemStart = i + 1;
      } else {
        depth++;
      }
    } else if (b === ASCII_RBRACKET || b === ASCII_RBRACE) {
      depth--;
      if (depth === 0 && b === ASCII_RBRACKET) {
        if (itemStart !== -1 && i > itemStart) {
          itemRanges.push([itemStart, i]);
        }
        closed = true;
        break;
      }
    } else if (b === ASCII_COMMA && depth === 1) {
      if (itemStart !== -1 && i > itemStart) {
        itemRanges.push([itemStart, i]);
      }
      itemStart = i + 1;
    }
  }

  if (!closed || itemRanges.length === 0) {
    return chunkBufferFastCdc(buf, opts);
  }

  const out: Buffer[] = [];
  let cursor = 0;
  for (const [s, e] of itemRanges) {
    if (s > cursor) {
      out.push(buf.subarray(cursor, s));
    }
    const itemBuf = buf.subarray(s, e);
    const subChunks = chunkBufferFastCdc(itemBuf, opts);
    for (const c of subChunks) out.push(c);
    cursor = e;
  }
  if (cursor < buf.length) {
    out.push(buf.subarray(cursor));
  }
  return out;
}
