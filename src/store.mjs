// Local import store for downloaded sessions: a DSH `/export` ZIP, a loose
// `session[.vN].jsonl[.zstd]`, or a directory of either. The archive is kept
// byte-for-byte under `<store>/<session-id>/` with an `import.json` index, so
// imported sessions are listed and selected like on-disk ones and their
// attachments stay available to the wire serializers.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { scanSession } from './dsh/extract.mjs';
import { readLogHeader } from './dsh/locate.mjs';
import { loadLogBuffer, loadLogZip } from './dsh/log.mjs';
import { isZstd } from './zstd-frames.mjs';
import { readZip } from './zip.mjs';

const ZIP_MAGIC = 0x04034b50;
const MANIFEST = 'import.json';
const ARCHIVE = 'dsh-session.zip';
const CANDIDATE_RE = /^(?:dsh-session-.*\.zip|session(?:-[^/]*)?(?:\.v\d+)?\.jsonl(?:\.zstd)?)$/;

export const defaultStore = (env = process.env) => env.AGENT_REQDUMP_STORE?.trim() || join(homedir(), '.agent_reqdump', 'imports');

const safeName = (id) => String(id).replace(/[^A-Za-z0-9._-]/g, '_');

/** Classify an input by name and magic bytes: `zip`, `zstd`, or `jsonl`. */
export function detectKind(path) {
  const name = basename(path).toLowerCase();
  const head = readFileSync(path).subarray(0, 8);
  if (head.readUInt32LE(0) === ZIP_MAGIC || name.endsWith('.zip')) return 'zip';
  if (isZstd(head) || name.endsWith('.zstd')) return 'zstd';
  if (name.endsWith('.jsonl')) return 'jsonl';
  return null;
}

function indexLog(log, extra) {
  const { steps, warnings } = scanSession(log);
  return {
    id: log.header?.id ?? null,
    version: log.header?.version ?? null,
    cwd: log.header?.cwd ?? null,
    createdAt: log.header?.createdAt ?? null,
    parentSession: log.header?.parentSession ?? null,
    origin: log.header?.origin ?? null,
    agentPreset: log.header?.agentPreset ?? null,
    events: log.events.length,
    turns: Math.max(0, ...steps.map((s) => s.turn)),
    steps: steps.length,
    dispatched: steps.filter((s) => s.dispatched).length,
    warnings: warnings.length,
    ...extra,
  };
}

function importZip(path, store, { force }) {
  const buf = readFileSync(path);
  const { logs, missing } = loadLogZip(buf);
  const root = logs.find((l) => !l.source.archivePath.includes('/')) ?? logs[0];
  if (!root?.header?.id) throw new Error(`${path}: no session header in the archive`);
  const dir = join(store, safeName(root.header.id));
  const entries = readZip(buf);
  const media = entries.filter((e) => e.name.startsWith('media/')).length;
  const files = entries.filter((e) => e.name.startsWith('files/')).length;
  const st = statSync(path);
  const previous = readManifest(dir);
  if (!force && previous && previous.source.path === path && previous.source.bytes === st.size && previous.source.mtimeMs === st.mtimeMs) {
    return { dir, skipped: true, manifest: previous };
  }
  mkdirSync(dir, { recursive: true });
  const target = join(dir, ARCHIVE);
  writeFileSync(target, buf);
  const manifest = {
    version: 1,
    sessionId: root.header.id,
    importedAt: new Date().toISOString(),
    source: { path, kind: 'zip', bytes: st.size, mtimeMs: st.mtimeMs },
    file: target,
    logs: logs.map((log) => indexLog(log, { archivePath: log.source.archivePath, root: log === root })),
    attachments: { media, files, missing: missing ?? null },
  };
  writeFileSync(join(dir, MANIFEST), JSON.stringify(manifest, null, 2));
  return { dir, skipped: false, manifest };
}

function importLog(path, store, { force }) {
  const header = readLogHeader(path);
  if (!header?.id) throw new Error(`${path}: not a session log`);
  const dir = join(store, safeName(header.id));
  const st = statSync(path);
  const previous = readManifest(dir);
  if (!force && previous && previous.source.path === path && previous.source.bytes === st.size && previous.source.mtimeMs === st.mtimeMs) {
    return { dir, skipped: true, manifest: previous };
  }
  mkdirSync(dir, { recursive: true });
  const name = basename(path);
  const target = join(dir, name);
  if (resolve(target) !== resolve(path)) copyFileSync(path, target);
  const log = loadLogBuffer(readFileSync(path), { path, kind: 'file' });
  const manifest = {
    version: 1,
    sessionId: header.id,
    importedAt: new Date().toISOString(),
    source: { path, kind: name.endsWith('.zstd') ? 'zstd' : 'jsonl', bytes: st.size, mtimeMs: st.mtimeMs },
    file: target,
    logs: [indexLog(log, { archivePath: null, root: true })],
    attachments: { media: 0, files: 0, missing: null },
  };
  writeFileSync(join(dir, MANIFEST), JSON.stringify(manifest, null, 2));
  return { dir, skipped: false, manifest };
}

/** Candidate session files directly inside `dir` (or below it with `recursive`), newest first. */
export function candidatesIn(dir, { recursive = false } = {}) {
  const out = [];
  const walk = (current, depth) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (recursive) walk(full, depth + 1);
      } else if (CANDIDATE_RE.test(entry.name)) {
        out.push({ path: full, mtimeMs: statSync(full).mtimeMs });
      }
    }
  };
  walk(dir, 0);
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs).map((c) => c.path);
}

/**
 * Import one file or every session file in a directory.
 * @returns {{ dir: string, skipped: boolean, manifest: object }[]}
 */
export function importSession(path, { store = defaultStore(), recursive = false, force = false } = {}) {
  mkdirSync(store, { recursive: true });
  if (statSync(path).isDirectory()) {
    const found = candidatesIn(path, { recursive });
    if (found.length === 0) throw new Error(`${path}: no dsh-session-*.zip or session*.jsonl inside`);
    return found.map((file) => importOne(file, store, { force }));
  }
  return [importOne(path, store, { force })];
}

function importOne(path, store, options) {
  const kind = detectKind(path);
  if (kind === 'zip') return importZip(path, store, options);
  if (kind === 'zstd' || kind === 'jsonl') return importLog(path, store, options);
  throw new Error(`${path}: not a ZIP or session log`);
}

export function readManifest(dir) {
  const file = join(dir, MANIFEST);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Every imported session directory under `store`. */
export function listImports(store = defaultStore()) {
  if (!existsSync(store)) return [];
  const out = [];
  for (const entry of readdirSync(store, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = readManifest(join(store, entry.name));
    if (manifest) out.push({ dir: join(store, entry.name), manifest, mtimeMs: Date.parse(manifest.importedAt) || 0 });
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * Resolve one imported log by id (exact or unique prefix): the root session or a subagent.
 * @returns {{ kind: 'import', file: string, archivePath: string|null, header: object, manifest: object }|null}
 */
export function findImported(store, id) {
  const lower = String(id).toLowerCase().replace(/^session-/, '');
  const matches = [];
  for (const item of listImports(store)) {
    for (const log of item.manifest.logs) {
      const candidate = String(log.id ?? '').toLowerCase().replace(/^session-/, '');
      if (candidate === lower || candidate.startsWith(lower)) {
        matches.push({ kind: 'import', file: item.manifest.file, archivePath: log.archivePath, header: log, manifest: item.manifest, id: log.id, cwd: log.cwd, version: log.version, mtimeMs: item.mtimeMs });
      }
    }
  }
  return matches[0] ?? null;
}

/** Attachment bytes of an imported archive keyed by attachment id. */
export function attachmentResolver(target) {
  const cache = new Map();
  const entries = target.archivePath === null ? [] : readZip(readFileSync(target.file));
  const byDigest = new Map();
  for (const entry of entries) {
    const digest = /(?:media\/|files\/[0-9a-f]{2}\/)(?:sha256[:-])?([0-9a-f]{8,64})/i.exec(entry.name)?.[1]?.toLowerCase();
    if (digest) byDigest.set(digest, entry);
  }
  const lookup = (ref) => {
    const digest = String(ref?.attachmentId ?? '').replace(/^sha256:/i, '').toLowerCase();
    if (!digest) return null;
    const entry = byDigest.get(digest) ?? [...byDigest].find(([d]) => d.startsWith(digest) || digest.startsWith(d))?.[1];
    if (!entry) return null;
    if (!cache.has(entry.name)) cache.set(entry.name, entry.data());
    return cache.get(entry.name);
  };
  return {
    image: (ref) => {
      const data = lookup(ref);
      return data ? { mediaType: ref.mediaType, data } : null;
    },
    file: (ref) => lookup(ref),
  };
}
