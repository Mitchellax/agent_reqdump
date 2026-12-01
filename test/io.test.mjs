import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync, zstdCompressSync } from 'node:zlib';
import { isZstd, iterZstdFrames, zstdDecompressAll } from '../src/zstd-frames.mjs';
import { readZip } from '../src/zip.mjs';
import { sampleSessionV4, toLogText, toZstdFrames } from './fixtures.mjs';

const frame = (s) => zstdCompressSync(Buffer.from(s));

test('walks concatenated frames and decodes them all', () => {
  const buf = Buffer.concat([frame('a\n'), frame('bb\n'), frame('ccc\n')]);
  assert.equal(isZstd(buf), true);
  const { frames } = iterZstdFrames(buf);
  assert.equal(frames.length, 3);
  assert.ok(frames.every((f) => !f.skippable));
  const out = zstdDecompressAll(buf);
  assert.equal(out.data.toString(), 'a\nbb\nccc\n');
  assert.equal(out.tornFrames, 0);
});

test('a torn trailing frame is dropped unless strict', () => {
  const good = frame('kept\n');
  const torn = frame('torn\n').subarray(0, 10);
  const lenient = zstdDecompressAll(Buffer.concat([good, torn]));
  assert.equal(lenient.data.toString(), 'kept\n');
  assert.equal(lenient.tornFrames, 1);
  assert.throws(() => zstdDecompressAll(Buffer.concat([good, torn]), { strict: true }));
});

test('session log roundtrip through the physical encoding', () => {
  const log = sampleSessionV4();
  const buf = toZstdFrames(log, 4);
  assert.equal(zstdDecompressAll(buf).data.toString(), toLogText(log));
});

test('reads a ZIP with stored and deflated entries', () => {
  const body = Buffer.from('{"type":"session"}\n');
  const zip = buildZip([
    { name: Buffer.from('session.v4.jsonl'), data: body, method: 0 },
    { name: Buffer.from('sub/session.v4.jsonl'), data: body, method: 8 },
    { name: Buffer.from('media/x.png'), data: Buffer.from('png'), method: 0 },
  ]);
  const read = readZip(zip);
  assert.deepEqual(read.map((e) => e.name), ['session.v4.jsonl', 'sub/session.v4.jsonl', 'media/x.png']);
  assert.equal(read[1].data().toString(), '{"type":"session"}\n');
});

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    let c = (crc ^ byte) & 0xff;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(items) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const item of items) {
    const data = item.method === 8 ? deflateRawSync(item.data) : item.data;
    const crc = crc32(item.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(item.method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(item.data.length, 22);
    lh.writeUInt16LE(item.name.length, 26);
    local.push(lh, item.name, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(item.method, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(item.data.length, 24);
    ch.writeUInt16LE(item.name.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, item.name);
    offset += lh.length + item.name.length + data.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, eocd]);
}
