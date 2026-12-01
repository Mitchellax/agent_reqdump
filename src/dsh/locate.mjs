// Locating DSH session logs on disk. Mirrors the layout of
// @deepseek-ai/dsh-session-persistence-jsonl (0.2.2-rc.3):
//   <home>/sessions/--<project-key>--/<encoded-session-id>/session[.vN].jsonl[.zstd]
// The numeric highest generation in a directory is the one DSH itself opens.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { isZstd, iterZstdFrames } from '../zstd-frames.mjs';

export const LOG_FILENAME_RE = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/;
export const CURRENT_FORMAT_VERSION = 4;

/** Resolve the DSH home the same way dsh-home-paths does, with a agent_reqdump override first. */
export function resolveDshHome(env = process.env) {
  for (const value of [env.AGENT_REQDUMP_DSH_HOME, env.DSH_HOME]) {
    if (value && value.trim()) return value.trim();
  }
  return join(homedir(), '.dsh');
}

/** The readable project-directory key for a cwd (port of `projectKey`). */
export function projectKey(cwd) {
  let readable = '';
  let separatorRun = false;
  for (const ch of cwd) {
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += `~${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
      separatorRun = false;
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root';
  return `--${slug.slice(0, 251)}--`;
}

/** Decode only the header frame of a log: enough to identify a session without reading events. */
export function readLogHeader(file) {
  const buf = readFileSync(file);
  let text;
  if (isZstd(buf)) {
    const { frames } = iterZstdFrames(buf);
    const first = frames.find((f) => !f.skippable);
    text = first ? zstdDecompressSync(buf.subarray(first.start, first.end)).toString('utf8') : '';
  } else {
    text = buf.subarray(0, Math.min(buf.length, 1 << 20)).toString('utf8');
  }
  const line = text.split('\n')[0];
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** Every session log under `root`, one entry per session (highest generation wins). */
export function listSessionFiles(root) {
  const out = [];
  let projectDirs;
  try {
    projectDirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return out;
  }
  for (const project of projectDirs) {
    const projectPath = join(root, project.name);
    for (const session of readdirSync(projectPath, { withFileTypes: true }).filter((d) => d.isDirectory())) {
      const dir = join(projectPath, session.name);
      let best = null;
      for (const name of readdirSync(dir)) {
        const m = LOG_FILENAME_RE.exec(name);
        if (!m) continue;
        const version = m[1] ? Number(m[1]) : 0;
        const file = join(dir, name);
        const st = statSync(file);
        if (!best || version > best.version || (version === best.version && st.mtimeMs > best.mtimeMs)) {
          best = { version, compression: m[2] ? 'zstd' : 'none', file, mtimeMs: st.mtimeMs, size: st.size };
        }
      }
      if (!best) continue;
      const header = readLogHeader(best.file);
      out.push({
        dir,
        dirName: session.name,
        projectKey: project.name,
        file: best.file,
        version: best.version,
        compression: best.compression,
        mtimeMs: best.mtimeMs,
        size: best.size,
        header,
        id: header?.id ?? session.name,
        cwd: header?.cwd,
        createdAt: header?.createdAt,
        parentSession: header?.parentSession,
        origin: header?.origin,
        agentPreset: header?.agentPreset,
      });
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Pick one session log by id (prefix match), by newest, or by exact file path. */
export function findSessionFile(root, { id, path, cwd } = {}) {
  if (path) {
    const header = readLogHeader(path);
    const st = statSync(path);
    return { dir: dirname(path), file: path, header, id: header?.id, cwd: header?.cwd, mtimeMs: st.mtimeMs, size: st.size, version: header?.version, compression: path.endsWith('.zstd') ? 'zstd' : 'none' };
  }
  let sessions = listSessionFiles(root);
  if (cwd) sessions = sessions.filter((s) => s.cwd && s.cwd.toLowerCase() === cwd.toLowerCase());
  if (id) {
    const strip = (s) => s.toLowerCase().replace(/^session-/, '');
    const lower = strip(id);
    sessions = sessions.filter((s) => strip(s.id) === lower || strip(s.id).startsWith(lower) || strip(s.dirName).startsWith(lower));
  }
  return sessions[0] ?? null;
}
