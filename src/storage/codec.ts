import zlib from 'node:zlib';

export type CompressionCodec = 'zstd' | 'deflate';

type ZstdFn = (buf: zlib.InputType) => Buffer;

const zstdCompressFn: ZstdFn | undefined = (
  zlib as unknown as { zstdCompressSync?: ZstdFn }
).zstdCompressSync;

const zstdDecompressFn: ZstdFn | undefined = (
  zlib as unknown as { zstdDecompressSync?: ZstdFn }
).zstdDecompressSync;

export function isZstdAvailable(): boolean {
  return typeof zstdCompressFn === 'function' && typeof zstdDecompressFn === 'function';
}

export function getDefaultCodec(): CompressionCodec {
  return isZstdAvailable() ? 'zstd' : 'deflate';
}

export function compressBuffer(input: Buffer, codec: CompressionCodec = getDefaultCodec()): Buffer {
  if (codec === 'zstd') {
    if (!zstdCompressFn) {
      throw new Error('zstd compression is not available in this Node.js runtime');
    }
    return zstdCompressFn(input);
  }
  return zlib.deflateSync(input);
}

export function decompressBuffer(input: Buffer, codec: CompressionCodec): Buffer {
  if (codec === 'zstd') {
    if (!zstdDecompressFn) {
      throw new Error('zstd decompression is not available in this Node.js runtime');
    }
    return zstdDecompressFn(input);
  }
  return zlib.inflateSync(input);
}
