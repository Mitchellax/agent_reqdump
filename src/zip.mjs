// Minimal ZIP reader (stored and DEFLATE entries) for DSH `/export` archives.
// Only the central directory is consulted; data descriptors and ZIP64 are not needed.

import { inflateRawSync } from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

function findEocd(buf) {
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
}

/** Entries of a ZIP archive as `{ name, size, compressedSize, method, crc, data() }`. */
export function readZip(buf) {
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('not a ZIP archive: end of central directory not found');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(p) !== CEN_SIG) throw new Error(`corrupt ZIP central directory at ${p}`);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compressedSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLength = buf.readUInt16LE(p + 28);
    const extraLength = buf.readUInt16LE(p + 30);
    const commentLength = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLength).toString('utf8');
    p += 46 + nameLength + extraLength + commentLength;
    if (buf.readUInt32LE(local) !== LOC_SIG) throw new Error(`corrupt ZIP local header for ${name}`);
    const localName = buf.readUInt16LE(local + 26);
    const localExtra = buf.readUInt16LE(local + 28);
    const dataStart = local + 30 + localName + localExtra;
    const raw = buf.subarray(dataStart, dataStart + compressedSize);
    entries.push({
      name,
      size,
      compressedSize,
      method,
      crc,
      data: () => (method === 0 ? raw : method === 8 ? inflateRawSync(raw) : (() => { throw new Error(`unsupported ZIP compression method ${method} for ${name}`); })()),
    });
  }
  return entries;
}
