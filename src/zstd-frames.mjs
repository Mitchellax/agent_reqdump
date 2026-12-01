// Concatenated-Zstandard-frame decoding. DSH session logs are one checksummed
// frame per durable append batch, and Node's zstdDecompressSync stops after the
// first frame, so frames are walked with the RFC 8878 layout and decoded one by one.

import { zstdDecompressSync } from 'node:zlib';

const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MASK = 0xfffffff0;
const SKIPPABLE_MAGIC = 0x184d2a50;
const FCS_SIZES = [0, 2, 4, 8];
const DID_SIZES = [0, 1, 2, 4];

/**
 * Byte ranges of every frame in `buf`; skippable frames carry no payload.
 * An incomplete trailing frame is reported as `{ torn: true }` instead of throwing,
 * matching how DSH's own reader treats a cut final frame.
 */
export function iterZstdFrames(buf) {
  const frames = [];
  let off = 0;
  while (off + 4 <= buf.length) {
    const magic = buf.readUInt32LE(off);
    if ((magic & SKIPPABLE_MASK) === SKIPPABLE_MAGIC) {
      if (off + 8 > buf.length) break;
      const size = buf.readUInt32LE(off + 4);
      frames.push({ start: off, end: off + 8 + size, skippable: true });
      off += 8 + size;
      continue;
    }
    if (magic !== ZSTD_MAGIC) throw new Error(`not a zstd frame at offset ${off}`);
    try {
      const end = frameEnd(buf, off);
      frames.push({ start: off, end, skippable: false });
      off = end;
    } catch (error) {
      // frameEnd only fails on truncation, so this is the cut final frame.
      if (error.message.startsWith('torn')) {
        frames.push({ start: off, end: buf.length, skippable: false, torn: true });
        break;
      }
      throw error;
    }
  }
  return { frames, tail: buf.length - off };
}

function frameEnd(buf, off) {
  let p = off + 4;
  const fhd = buf[p++];
  const fcsFlag = fhd >> 6;
  const singleSegment = (fhd >> 5) & 1;
  const checksum = (fhd >> 2) & 1;
  const didFlag = fhd & 3;
  if (!singleSegment) p += 1;
  p += DID_SIZES[didFlag];
  p += FCS_SIZES[fcsFlag] || (singleSegment ? 1 : 0);
  for (;;) {
    if (p + 3 > buf.length) throw new Error(`torn zstd frame at offset ${off}`);
    const bh = buf.readUIntLE(p, 3);
    const last = bh & 1;
    const type = (bh >> 1) & 3;
    const size = bh >> 3;
    p += 3;
    p += type === 1 ? 1 : size;
    if (last) break;
  }
  if (checksum) p += 4;
  if (p > buf.length) throw new Error(`torn zstd frame at offset ${off}`);
  return p;
}

/** Whether `buf` starts with a zstd magic number. */
export function isZstd(buf) {
  return buf.length >= 4 && buf.readUInt32LE(0) === ZSTD_MAGIC;
}

/**
 * Decode every zstd frame of `buf`.
 * `strict` rejects a torn trailing frame; otherwise the torn tail is dropped and
 * reported, matching DSH's own crash-recovery reading of a cut final frame.
 */
export function zstdDecompressAll(buf, { strict = false } = {}) {
  const { frames, tail } = iterZstdFrames(buf);
  const parts = [];
  let torn = 0;
  for (const frame of frames) {
    if (frame.skippable) continue;
    if (frame.torn) {
      if (strict) throw new Error(`torn trailing zstd frame at offset ${frame.start}`);
      torn += 1;
      continue;
    }
    try {
      parts.push(zstdDecompressSync(buf.subarray(frame.start, frame.end)));
    } catch (error) {
      if (strict) throw error;
      torn += 1;
    }
  }
  return {
    data: Buffer.concat(parts),
    frames: frames.length,
    tornFrames: torn,
    tailBytes: tail,
  };
}
