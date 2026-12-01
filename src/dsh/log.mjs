// Loading a DSH session log into `{ header, events, warnings, source }`.
// Accepts the raw `.jsonl`, the default `.jsonl.zstd`, or a `/export` ZIP.

import { readFileSync } from 'node:fs';
import { isZstd, zstdDecompressAll } from '../zstd-frames.mjs';
import { readZip } from '../zip.mjs';

const LOG_IN_ZIP_RE = /(?:^|\/)session(?:\.v\d+)?\.jsonl$/;

/** Parse decoded JSONL text. A torn tail (no trailing newline or invalid JSON) is dropped and reported. */
export function parseLogText(text, source) {
  const warnings = [];
  const newlined = text.endsWith('\n');
  const lines = text.split('\n');
  if (!newlined) lines.pop();
  if (lines.at(-1) === '') lines.pop();
  if (lines.length === 0) throw new Error(`${source}: empty log`);
  let header;
  try {
    header = JSON.parse(lines[0]);
  } catch {
    throw new Error(`${source}: first line is not a JSON header`);
  }
  const events = [];
  for (let i = 1; i < lines.length; i += 1) {
    let event;
    try {
      event = JSON.parse(lines[i]);
    } catch {
      warnings.push(`dropped unparsable row at line ${i + 1}`);
      continue;
    }
    if (!event || typeof event.type !== 'string' || typeof event.seq !== 'number') {
      warnings.push(`dropped malformed row at line ${i + 1}`);
      continue;
    }
    events.push(event);
  }
  const gaps = [];
  for (let i = 1; i < events.length; i += 1) {
    if (events[i].seq !== events[i - 1].seq + 1) gaps.push(`${events[i - 1].seq}->${events[i].seq}`);
  }
  if (gaps.length) warnings.push(`non-contiguous seq: ${gaps.slice(0, 5).join(', ')}${gaps.length > 5 ? ' …' : ''}`);
  return { header, events, warnings, source: { ...source, eventCount: events.length } };
}

/** Load one log from bytes; compression is detected by magic, not by file name. */
export function loadLogBuffer(buf, source = {}) {
  if (isZstd(buf)) {
    const { data, frames, tornFrames, tailBytes } = zstdDecompressAll(buf);
    const log = parseLogText(data.toString('utf8'), source);
    log.source = { ...log.source, bytesCompressed: buf.length, bytesDecompressed: data.length, frames };
    if (tornFrames) log.warnings.push(`${tornFrames} torn zstd frame(s) skipped`);
    if (tailBytes) log.warnings.push(`${tailBytes} trailing byte(s) ignored`);
    return log;
  }
  return parseLogText(buf.toString('utf8'), { ...source, bytesDecompressed: buf.length });
}

/** Load one log file from disk. */
export function loadLogFile(path) {
  return loadLogBuffer(readFileSync(path), { path, kind: 'file' });
}

/**
 * Load every session log inside a DSH `/export` ZIP.
 * Returns `{ logs, missing }` where `logs[0]` is the root session when present.
 */
export function loadLogZip(pathOrBuffer) {
  const buf = Buffer.isBuffer(pathOrBuffer) ? pathOrBuffer : readFileSync(pathOrBuffer);
  const entries = readZip(buf);
  const logs = [];
  for (const entry of entries) {
    if (!LOG_IN_ZIP_RE.test(entry.name)) continue;
    const log = loadLogBuffer(entry.data(), { path: entry.name, kind: 'zip-entry', zip: typeof pathOrBuffer === 'string' ? pathOrBuffer : undefined });
    log.source.archivePath = entry.name;
    logs.push(log);
  }
  if (logs.length === 0) throw new Error('no session log inside the ZIP');
  logs.sort((a, b) => (a.source.archivePath.includes('/') ? 1 : 0) - (b.source.archivePath.includes('/') ? 1 : 0));
  const missing = entries.find((e) => e.name === 'attachments-missing.txt');
  return { logs, missing: missing ? missing.data().toString('utf8') : null };
}
