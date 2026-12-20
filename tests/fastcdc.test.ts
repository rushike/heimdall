import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { chunkBufferFastCdc, chunkJsonArrayLossless } from '../src/storage/fastcdc.js';

function makeDeterministicText(lines: number): string {
  const out: string[] = [];
  for (let i = 0; i < lines; i++) {
    const h = crypto.createHash('sha256').update(`line-${i}`).digest('hex');
    out.push(`line ${String(i).padStart(5, '0')}: ${h} payload data for chunking test`);
  }
  return out.join('\n');
}

describe('FastCDC chunking', () => {
  it('returns small buffers intact as a single chunk', () => {
    const buf = Buffer.from('hello world, short message');
    const chunks = chunkBufferFastCdc(buf);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].equals(buf)).toBe(true);
  });

  it('splits large buffers deterministically and reconstructs byte-for-byte', () => {
    const buf = Buffer.from(makeDeterministicText(1500), 'utf8'); // ~150 KB
    expect(buf.length).toBeGreaterThan(100_000);

    const chunks = chunkBufferFastCdc(buf, {
      thresholdBytes: 16 * 1024,
      minBytes: 4 * 1024,
      avgBytes: 16 * 1024,
      maxBytes: 32 * 1024,
    });

    expect(chunks.length).toBeGreaterThan(3);
    for (let i = 0; i < chunks.length - 1; i++) {
      expect(chunks[i].length).toBeGreaterThanOrEqual(4 * 1024);
      expect(chunks[i].length).toBeLessThanOrEqual(32 * 1024);
    }
    expect(Buffer.concat(chunks).equals(buf)).toBe(true);
  });

  it('resists boundary shift after inserting text near the start', () => {
    const base = makeDeterministicText(1800);
    const modified = `INSERTED HEADER LINE AT TOP\n${base}`;

    const baseHashes = chunkBufferFastCdc(Buffer.from(base, 'utf8')).map((c) =>
      crypto.createHash('sha256').update(c).digest('hex'),
    );
    const modHashes = chunkBufferFastCdc(Buffer.from(modified, 'utf8')).map((c) =>
      crypto.createHash('sha256').update(c).digest('hex'),
    );

    const baseSet = new Set(baseHashes);
    const shared = modHashes.filter((h) => baseSet.has(h)).length;
    expect(shared).toBeGreaterThan(baseHashes.length * 0.5);
  });

  it('chunkJsonArrayLossless splits messages losslessly and preserves shared prefixes', () => {
    const turn1Obj = {
      model: 'gpt-4o',
      messages: [
        { role: 'system', content: 'System prompt with quotes \\"hi\\" and emoji 🚀' },
        { role: 'user', content: 'First question with {braces} and [brackets]' },
      ],
      max_tokens: 1024,
    };
    const turn2Obj = {
      ...turn1Obj,
      messages: [
        ...turn1Obj.messages,
        { role: 'assistant', content: 'First answer' },
        { role: 'user', content: 'Second question' },
      ],
    };

    const buf1 = Buffer.from(JSON.stringify(turn1Obj), 'utf8');
    const buf2 = Buffer.from(JSON.stringify(turn2Obj), 'utf8');

    const c1 = chunkJsonArrayLossless(buf1);
    const c2 = chunkJsonArrayLossless(buf2);

    expect(c1.length).toBeGreaterThan(2);
    expect(Buffer.concat(c1).equals(buf1)).toBe(true);
    expect(Buffer.concat(c2).equals(buf2)).toBe(true);

    // Every chunk before the closing tail of turn 1 matches the exact prefix of turn 2
    for (let i = 0; i < c1.length - 1; i++) {
      expect(c2[i].equals(c1[i])).toBe(true);
    }
  });

  it('chunkJsonArrayLossless handles Gemini Cloud Code contents and falls back for non-JSON', () => {
    const geminiBuf = Buffer.from(
      JSON.stringify({
        model: 'gemini-2.5-pro',
        request: {
          systemInstruction: { parts: [{ text: 'sys' }] },
          contents: [
            { role: 'user', parts: [{ text: 'hello' }] },
            { role: 'model', parts: [{ text: 'world' }] },
          ],
        },
      }),
      'utf8',
    );
    const chunks = chunkJsonArrayLossless(geminiBuf);
    expect(chunks.length).toBeGreaterThan(2);
    expect(Buffer.concat(chunks).equals(geminiBuf)).toBe(true);

    const plainBuf = Buffer.from('not json at all', 'utf8');
    const plainChunks = chunkJsonArrayLossless(plainBuf);
    expect(plainChunks).toHaveLength(1);
    expect(plainChunks[0].equals(plainBuf)).toBe(true);
  });
});
