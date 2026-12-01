#!/usr/bin/env node
// agent_reqdump CLI: import or locate a DSH session, rebuild its model requests,
// and write replay artifacts (record, wire body, curl/PowerShell/python snippets).

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { recordForStep, scanSession, selectRecords, stepSummary } from './dsh/extract.mjs';
import { listSessionFiles, resolveDshHome } from './dsh/locate.mjs';
import { loadLogFile, loadLogZip } from './dsh/log.mjs';
import { readProfile } from './dsh/profile.mjs';
import { attachmentResolver, candidatesIn, defaultStore, detectKind, findImported, importSession, listImports } from './store.mjs';
import { buildWire } from './wire/index.mjs';
import { snippets } from './wire/replay.mjs';

const HELP = `agent_reqdump — rebuild the model requests behind a DSH session

Usage: agent_reqdump <command> [options]

Commands
  sessions        List session logs: on-disk DSH sessions and imported ones (newest first)
  import <path>   Import a downloaded session (/export ZIP, session*.jsonl[.zstd], or a directory of them)
  extract [path]  Rebuild requests and write replay files; <path> is a ZIP / log / directory (newest file)
  show <file>     Print a saved record: --as body|curl|pwsh|python|summary

Options (extract)
  --session <id>        Session id or unique prefix, on disk or imported (default: $DSH_SESSION_ID, else newest)
  --source <src>        disk | import: where --session is looked up (default disk first, then imports)
  --path <file>         Load one log file (session[.vN].jsonl or .jsonl.zstd)
  --zip <file>          Load a DSH /export ZIP without importing it
  --home <dir>          DSH home (default $DSH_HOME, else ~/.dsh)
  --cwd <dir>           Prefer the newest session of this project
  --last <N>            Last N turns (default 3)
  --steps <N>           Last N model calls instead of turns
  --turn <T> [--step <S>]  One explicit step
  --last-step           With --turn: only that turn's last dispatched step
  --kind <k>            conversation | auxiliary | all (default conversation)
  --wire <mode>         auto | anthropic-messages | openai-chat | none (default auto)
  --system-role <role>  Force the prompt role for openai-chat: system | developer
  --base-url <url>      Override the route endpoint
  --no-stream          Set stream:false in the wire body
  --out <dir>           Output directory (default ./agent_reqdump-out)
  --format <f>          files | json | jsonl | summary (default files)
  --profile <name>      DSH profile to read routes from (default $DSH_PROFILE)

Options (import / sessions)
  --store <dir>         Import store (default $AGENT_REQDUMP_STORE, else ~/.agent_reqdump/imports)
  --recursive           import: also scan subdirectories
  --force               import: re-index even when the file is unchanged
  --imports             sessions: list imported sessions only
`;

function parse(argv) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        session: { type: 'string' }, path: { type: 'string' }, zip: { type: 'string' }, home: { type: 'string' }, cwd: { type: 'string' },
        last: { type: 'string' }, steps: { type: 'string' }, turn: { type: 'string' }, step: { type: 'string' }, 'last-step': { type: 'boolean' }, kind: { type: 'string' },
        wire: { type: 'string' }, 'system-role': { type: 'string' }, 'base-url': { type: 'string' }, 'no-stream': { type: 'boolean' }, out: { type: 'string' }, format: { type: 'string' },
        profile: { type: 'string' }, as: { type: 'string' }, help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' },
        store: { type: 'string' }, source: { type: 'string' }, recursive: { type: 'boolean' }, force: { type: 'boolean' }, imports: { type: 'boolean' },
      },
    });
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${HELP}`);
    process.exit(2);
  }
}

const die = (message) => {
  process.stderr.write(`agent_reqdump: ${message}\n`);
  process.exit(1);
};

const fmtTime = (ms) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 19) : '-');
const homeOf = (values) => resolveDshHome({ ...process.env, ...(values.home ? { AGENT_REQDUMP_DSH_HOME: values.home } : {}) });
const storeOf = (values) => values.store ?? defaultStore();

function usageText(usage) {
  if (!usage) return '-';
  return `${usage.inputTokens ?? 0}${usage.cacheReadTokens ? `(+${usage.cacheReadTokens} cached)` : ''}/${usage.outputTokens ?? 0}`;
}

const WIDTHS = [7, 44, 20, 5, 6, 9, 14, 20, 20];

// Accepts materialized records or `stepSummary` rows.
function table(rows) {
  const conversation = rows.filter((r) => r.kind === 'conversation');
  process.stdout.write(`${['step', 'provider/model', 'wire', 'msgs', 'tools', 'chars', 'finish', 'in/out tok', 'request time (UTC)'].map((h, i) => h.padEnd(WIDTHS[i])).join('  ')}\n`);
  for (const r of conversation) {
    const usage = r.usage ?? r.response?.usage ?? null;
    const attempts = r.attempts?.length ?? r.response?.attempts?.length ?? 0;
    const finish = r.finish ?? r.response?.finish ?? null;
    const failure = r.failure ?? r.response?.failure ?? null;
    const cells = [
      `${r.turn}.${r.step}`,
      `${r.route?.provider ?? '-'}/${r.route?.model ?? '-'}`,
      r.wire?.protocol ?? r.wireBlocked ?? (r.dispatched === false ? 'not dispatched' : 'logical'),
      String(r.messageCount ?? r.request?.messages?.length ?? '-'),
      String(r.toolCount ?? r.request?.tools?.length ?? '-'),
      String(r.approxChars ?? r.request?.stats?.approxChars ?? '-'),
      finish ?? (failure ? `error:${failure.code}` : attempts ? `unsettled(${attempts})` : '-'),
      usageText(usage),
      fmtTime(r.time?.request ?? null),
    ];
    process.stdout.write(`${cells.map((c, i) => c.padEnd(WIDTHS[i])).join('  ')}\n`);
  }
  for (const r of rows.filter((x) => x.kind === 'auxiliary')) process.stdout.write(`aux   ${r.aux.padEnd(12)} seq=${r.seq.event} ${r.route?.provider ?? '-'}/${r.route?.model ?? '-'} fidelity=${r.fidelity.level}\n`);
}

function sessions(values) {
  const home = homeOf(values);
  const local = values.imports ? [] : listSessionFiles(join(home, 'sessions')).map((s) => ({ src: 'disk', ...s }));
  const imported = listImports(storeOf(values)).flatMap((item) => item.manifest.logs.map((log) => ({ src: log.root ? 'import' : 'subagent', id: log.id, cwd: log.cwd, version: log.version, mtimeMs: item.mtimeMs, createdAt: log.createdAt, size: item.manifest.source.bytes, origin: log.origin ?? null, parentSession: log.parentSession ?? null, file: item.manifest.file, turns: log.turns, steps: log.dispatched })));
  const all = [...local, ...imported].sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (values.json) {
    process.stdout.write(`${JSON.stringify(all.map((s) => ({ ...s, header: undefined })), null, 2)}\n`);
    return;
  }
  process.stdout.write(`${'mtime'.padEnd(20)}  ${'src'.padEnd(9)}  ${'ver'.padEnd(3)}  ${'turns'.padEnd(5)}  ${'steps'.padEnd(5)}  id                                       cwd\n`);
  for (const s of all.slice(0, 80)) {
    process.stdout.write(`${fmtTime(s.mtimeMs).padEnd(20)}  ${s.src.padEnd(9)}  ${String(s.version ?? '-').padEnd(3)}  ${String(s.turns ?? '-').padEnd(5)}  ${String(s.steps ?? '-').padEnd(5)}  ${String(s.id ?? s.dirName).padEnd(40)}  ${s.cwd ?? '-'}\n`);
  }
  if (all.length > 80) process.stdout.write(`… ${all.length - 80} more\n`);
}

function importCmd(values, target) {
  if (!target) die('import needs a ZIP, a session log, or a directory');
  let results;
  try {
    results = importSession(resolve(target), { store: storeOf(values), recursive: values.recursive, force: values.force });
  } catch (error) {
    die(error.message);
  }
  process.stdout.write(`${'session'.padEnd(40)}  ${'src'.padEnd(6)}  ${'logs'.padEnd(4)}  ${'turns'.padEnd(5)}  ${'steps'.padEnd(5)}  ${'attach'.padEnd(6)}  ${'status'.padEnd(8)}  store\n`);
  for (const { dir, skipped, manifest } of results) {
    const root = manifest.logs.find((l) => l.root) ?? manifest.logs[0];
    const attach = manifest.attachments.media + manifest.attachments.files;
    process.stdout.write(`${root.id.padEnd(40)}  ${manifest.source.kind.padEnd(6)}  ${String(manifest.logs.length).padEnd(4)}  ${String(root.turns).padEnd(5)}  ${String(root.dispatched).padEnd(5)}  ${String(attach).padEnd(6)}  ${(skipped ? 'unchanged' : 'imported').padEnd(8)}  ${dir}\n`);
  }
  if (results.some((r) => r.manifest.attachments.missing)) process.stderr.write(`agent_reqdump: some attachments were missing from the archive (attachments-missing.txt)\n`);
}

// Resolve the log to work on and, for imports, the attachment resolver.
function loadTarget(values, positional) {
  if (positional) {
    const p = resolve(positional);
    if (statSync(p).isDirectory()) {
      const newest = candidatesIn(p)[0];
      if (!newest) die(`${p}: no dsh-session-*.zip or session*.jsonl inside`);
      process.stderr.write(`agent_reqdump: using ${newest}\n`);
      return loadTarget({ ...values, positional: undefined, [detectKind(newest) === 'zip' ? 'zip' : 'path']: newest });
    }
    const kind = detectKind(p);
    if (!kind) die(`${p}: not a ZIP or session log`);
    return loadTarget({ ...values, positional: undefined, [kind === 'zip' ? 'zip' : 'path']: p });
  }
  if (values.zip) {
    const { logs, missing } = loadLogZip(values.zip);
    if (missing) process.stderr.write(`agent_reqdump: ${missing}`);
    return { log: logs[0], found: null, attachments: attachmentResolver({ file: values.zip, archivePath: logs[0].source.archivePath }) };
  }
  if (values.path) return { log: loadLogFile(values.path), found: null, attachments: null };
  const home = homeOf(values);
  const id = values.session ?? process.env.DSH_SESSION_ID ?? null;
  const found = listSessionFiles(join(home, 'sessions'));
  const lower = id?.toLowerCase().replace(/^session-/, '');
  const match = (s) => {
    if (!lower) return true;
    const sid = String(s.id).toLowerCase().replace(/^session-/, '');
    return sid === lower || sid.startsWith(lower) || s.dirName.toLowerCase().startsWith(lower);
  };
  const imported = values.source === 'disk' ? null : findImported(storeOf(values), id ?? '');
  const local = values.source === 'import' ? [] : found.filter((s) => match(s) && (!values.cwd || s.cwd?.toLowerCase() === values.cwd.toLowerCase()));
  if (imported && (local.length === 0 || values.source === 'import')) {
    const logs = imported.archivePath === null ? [loadLogFile(imported.file)] : loadLogZip(imported.file).logs;
    const log = logs.find((l) => l.source.archivePath === imported.archivePath) ?? logs[0];
    process.stderr.write(`agent_reqdump: imported session ${log.header.id} from ${imported.file}\n`);
    return { log, found: null, attachments: attachmentResolver(imported) };
  }
  if (!local.length) die(`no session log found under ${join(home, 'sessions')} or the import store${id ? ` for id "${id}"` : ''}`);
  process.stderr.write(`agent_reqdump: disk session ${local[0].id} from ${local[0].file}\n`);
  return { log: loadLogFile(local[0].file), found: local[0], attachments: null };
}

function show(values, file) {
  if (!file) die('show needs a record file');
  const record = JSON.parse(readFileSync(file, 'utf8'));
  const as = values.as ?? 'summary';
  if (as === 'body') process.stdout.write(`${JSON.stringify(record.wire?.body ?? record.captured?.body, null, 2)}\n`);
  else if (as === 'summary') process.stdout.write(`${JSON.stringify(summarize(record), null, 2)}\n`);
  else {
    if (!record.wire) die('record has no wire form');
    const s = snippets(record.wire, join(basename(file).replace(/\.json$/, ''), 'body.json'));
    process.stdout.write(as === 'curl' ? s.curl : as === 'pwsh' ? s.pwsh : as === 'python' ? s.python : die(`unknown --as ${as}`));
  }
}

function extract(values, positional) {
  const { log, found, attachments } = loadTarget(values, positional);
  const format = values.format ?? 'files';
  const profile = values.wire === 'none' || format === 'summary' ? null : readProfile({ home: homeOf(values), profile: values.profile });
  // Scan is cheap; only the selected steps are materialized below.
  const { steps, aux, warnings } = scanSession(log);
  if (steps.length === 0 && aux.length === 0) die('no dispatched request in this log');
  const kinds = values.kind === 'all' ? 'all' : values.kind === 'auxiliary' ? ['auxiliary'] : [values.kind ?? 'conversation'];
  let selected = selectRecords([...steps, ...aux], {
    kinds,
    lastTurns: values.turn === undefined && !values.steps ? Number(values.last ?? 3) : undefined,
    lastSteps: values.steps ? Number(values.steps) : undefined,
    turn: values.turn !== undefined ? Number(values.turn) : undefined,
    step: values.step !== undefined ? Number(values.step) : undefined,
  });
  if (values['last-step']) selected = selected.filter((item) => item.kind !== 'conversation' || item === selected.filter((i) => i.kind === 'conversation').at(-1));
  const wireProtocol = values.wire === 'anthropic-messages' || values.wire === 'openai-chat' ? values.wire : undefined;

  if (format === 'summary') {
    table(selected.map((item) => (item.kind === 'conversation' ? stepSummary(log, item) : item)));
  } else {
    const records = selected.map((item) => (item.kind === 'conversation' ? recordForStep(log, item) : item));
    for (const record of records) {
      if (record.kind !== 'conversation' || values.wire === 'none') continue;
      const { wire, reason } = buildWire(record, { profile, baseUrl: values['base-url'], stream: !values['no-stream'], protocol: wireProtocol, systemRole: values['system-role'], attachments });
      if (wire) record.wire = wire;
      else record.wireBlocked = reason ?? 'none';
    }
    if (format === 'json') {
      process.stdout.write(`${JSON.stringify(records, null, 2)}\n`);
    } else if (format === 'jsonl') {
      for (const record of records) process.stdout.write(`${JSON.stringify(record)}\n`);
    } else {
      const out = resolve(values.out ?? 'agent_reqdump-out', (log.header?.id ?? basename(found?.dir ?? values.path ?? values.zip ?? 'session')).replace(/^session-/, '').slice(0, 12));
      mkdirSync(out, { recursive: true });
      const index = [];
      for (const record of records) {
        const stem = record.kind === 'conversation' ? `turn-${record.turn}.step-${record.step}` : `aux-${record.aux}.${record.seq.event}`;
        writeFileSync(join(out, `${stem}.json`), JSON.stringify(record, null, 2));
        const entry = { file: `${stem}.json`, kind: record.kind, ...(record.kind === 'conversation' ? { turn: record.turn, step: record.step, provider: record.route.provider, model: record.route.model, wire: record.wire?.protocol ?? null, url: record.wire?.url ?? null, fidelity: record.wire?.fidelity.level ?? record.fidelity.level, notes: [...record.fidelity.notes, ...(record.wire?.fidelity.notes ?? [])] } : { aux: record.aux }) };
        if (record.wire) {
          const bodyFile = join(out, `${stem}.body.json`);
          writeFileSync(bodyFile, JSON.stringify(record.wire.body, null, 2));
          const s = snippets(record.wire, basename(bodyFile));
          writeFileSync(join(out, `${stem}.curl.sh`), s.curl);
          writeFileSync(join(out, `${stem}.replay.ps1`), s.pwsh);
          writeFileSync(join(out, `${stem}.replay.py`), s.python);
          entry.body = basename(bodyFile);
        }
        index.push(entry);
      }
      writeFileSync(join(out, 'index.json'), JSON.stringify({ session: { id: log.header?.id, cwd: log.header?.cwd, formatVersion: log.header?.version, source: log.source }, records: index, warnings }, null, 2));
      process.stdout.write(`wrote ${records.length} record(s) to ${out}\n`);
      table(records);
      process.stdout.write(`\nWARNING: these files contain the full prompts and tool output of the session. Do not commit them.\n`);
    }
  }
  for (const warning of [...(log.warnings ?? []), ...warnings, ...(profile?.warnings ?? [])]) process.stderr.write(`agent_reqdump: ${warning}\n`);
}

function summarize(record) {
  if (record.kind !== 'conversation') return record;
  return {
    session: record.session,
    step: `${record.turn}.${record.step}`,
    route: record.route,
    config: record.request.config,
    tools: record.request.tools.map((t) => t.name),
    messages: record.request.messages.map((m) => ({ seq: m.seq, role: m.role, source: m.source?.kind, blocks: (m.content ?? []).map((b) => b.type), chars: (m.content ?? []).reduce((n, b) => n + (b.text?.length ?? b.arguments?.length ?? 0), 0) })),
    response: { finish: record.response?.finish, usage: record.response?.usage, failure: record.response?.failure },
    fidelity: record.fidelity,
    wire: record.wire ? { api: record.wire.api, url: record.wire.url, protocol: record.wire.protocol, fidelity: record.wire.fidelity } : null,
  };
}

function main() {
  const { values, positionals } = parse(process.argv.slice(2));
  const [command, arg] = positionals;
  if (values.help || !command) {
    process.stdout.write(HELP);
    return;
  }
  if (command === 'sessions') sessions(values);
  else if (command === 'import') importCmd(values, arg);
  else if (command === 'show') show(values, arg);
  else if (command === 'extract') extract(values, arg);
  else die(`unknown command "${command}"\n\n${HELP}`);
}

main();
