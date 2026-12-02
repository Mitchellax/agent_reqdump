#!/usr/bin/env node
// agent_reqdump CLI: import or locate a DSH session, rebuild its model requests,
// and write replay artifacts (record, wire body, curl/PowerShell/python snippets).

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { recordForStep, scanSession, selectRecords, stepSummary } from './dsh/extract.mjs';
import { listSessionFiles, resolveDshHome } from './dsh/locate.mjs';
import { loadLogFile, loadLogZip } from './dsh/log.mjs';
import { readProfile } from './dsh/profile.mjs';
import { searchLog, verdict } from './dsh/search.mjs';
import { attachmentResolver, candidatesIn, defaultStore, detectKind, findImported, importSession, listImports } from './store.mjs';
import { buildWire } from './wire/index.mjs';
import { snippets } from './wire/replay.mjs';

const HELP = `agent_reqdump — rebuild the model requests behind a DSH session

Usage: agent_reqdump <command> [options]

Commands
  sessions        List session logs: on-disk DSH sessions and imported ones (newest first)
  import <path>   Import a downloaded session (/export ZIP, session*.jsonl[.zstd], or a directory of them)
  extract [path]  Rebuild requests and write replay files; <path> is a ZIP / log / directory (newest file)
  search <text>   Where does this text appear in a session? Coordinates only, never content —
                  the input-vs-model-output verdict separates local-context injection from a
                  model-service bleed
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
  --out <dir>           Output directory (default $AGENT_REQDUMP_OUT, else ~/.agent_reqdump/out — never a workspace)
  --format <f>          files | json | jsonl | summary (default files); json/jsonl write a file unless --stdout
  --stdout             Print full records / bodies to stdout (their content enters the calling conversation)
  --profile <name>      DSH profile to read routes from (default $DSH_PROFILE)

Options (search)
  --session <id>        Session to search (same resolution as extract; the text is not printed)
  --turn <T>            Restrict to turn-tagged events of one turn
  --case                Case-sensitive matching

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
        profile: { type: 'string' }, as: { type: 'string' }, help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, stdout: { type: 'boolean' },
        store: { type: 'string' }, source: { type: 'string' }, recursive: { type: 'boolean' }, force: { type: 'boolean' }, imports: { type: 'boolean' },
        case: { type: 'boolean' },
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
// Output never lands inside a workspace by default: dumps of one session must not be
// discoverable by the file tools of another session sharing that cwd.
const outRoot = (values) => values.out ?? process.env.AGENT_REQDUMP_OUT?.trim() ?? join(homedir(), '.agent_reqdump', 'out');
const CONTENT_WARNING = 'WARNING: these files hold another session\'s prompts and tool output. Do not read them back into this conversation unless the user asks for their content, and do not commit them.';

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
    process.stderr.write(`agent_reqdump: imported session ${log.header.id} from ${imported.file} (${log.events.length} events, ${imported.header.dispatched ?? '?'} dispatched steps)\n`);
    return { log, found: null, attachments: attachmentResolver(imported) };
  }
  if (!local.length) die(`no session log found under ${join(home, 'sessions')} or the import store${id ? ` for id "${id}"` : ''}`);
  const log = loadLogFile(local[0].file);
  let line = `agent_reqdump: disk session ${local[0].id} from ${local[0].file} (${log.events.length} events)`;
  if (imported && imported.id === local[0].id) {
    line += `; the import store also holds this id (${imported.file} — ${imported.header.events} events) — pass --source import to use the archive`;
    if (imported.header.events !== log.events.length) line += ' [revisions differ: pick the source deliberately]';
  }
  process.stderr.write(`${line}\n`);
  return { log, found: local[0], attachments: null };
}

// `show` never prints record or body content unless --stdout is given: a body in a tool
// result would put another session's conversation into the calling session's context.
function searchCmd(values, query) {
  if (!query) die('search needs a text fragment (it is never printed)');
  const { log } = loadTarget(values, undefined);
  const { matches, inInput, inOutput, inAux } = searchLog(log, query, {
    caseSensitive: values.case,
    turn: values.turn !== undefined ? Number(values.turn) : undefined,
  });
  if (matches.length === 0) {
    process.stdout.write(`no match anywhere in ${log.header?.id ?? 'this log'} (${log.events.length} events)\n`);
    return;
  }
  process.stdout.write(`${'where'.padEnd(7)}  ${'seq'.padEnd(7)}  ${'type'.padEnd(30)}  ${'role'.padEnd(10)}  ${'source'.padEnd(20)}  ${'turn.step'.padEnd(9)}  hits\n`);
  const row = (where, m) => process.stdout.write(`${where.padEnd(7)}  ${String(m.seq).padEnd(7)}  ${m.type.padEnd(30)}  ${(m.role ?? '-').padEnd(10)}  ${(m.sourceKind ?? (m.type === 'tool/call' ? 'model output' : '-')).padEnd(20)}  ${m.turn !== null ? `${m.turn}.${m.step ?? '-'}` : '-'}  ${m.hits}\n`);
  for (const m of inInput) row('input', m);
  for (const m of inOutput) row('model', m);
  for (const m of inAux) row('aux', m);
  process.stdout.write(`\n${verdict({ inInput, inOutput, inAux })}\n`);
}

function show(values, file) {
  if (!file) die('show needs a record file');
  const record = JSON.parse(readFileSync(file, 'utf8'));
  const as = values.as ?? 'summary';
  if (as === 'body') {
    const bodyFile = join(dirname(file), `${basename(file).replace(/\.json$/, '')}.body.json`);
    if (record.wire?.body && !existsSync(bodyFile)) writeFileSync(bodyFile, JSON.stringify(record.wire.body, null, 2));
    if (values.stdout) {
      process.stderr.write('agent_reqdump: printing full body to stdout; it will enter this conversation\n');
      process.stdout.write(`${JSON.stringify(record.wire?.body ?? record.captured?.body, null, 2)}\n`);
    } else {
      process.stdout.write(`${record.wire?.body ? bodyFile : `record has no wire body; see ${file}`}\n`);
    }
  } else if (as === 'summary') {
    process.stdout.write(`${JSON.stringify(summarize(record), null, 2)}\n`);
  } else {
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
    if ((format === 'json' || format === 'jsonl') && values.stdout) {
      process.stderr.write('agent_reqdump: printing full records to stdout; their content will enter this conversation\n');
      if (format === 'json') process.stdout.write(`${JSON.stringify(records, null, 2)}\n`);
      else for (const record of records) process.stdout.write(`${JSON.stringify(record)}\n`);
    } else if (format === 'json' || format === 'jsonl') {
      // Full records go to a file; only its path returns to the conversation.
      const out = join(outRoot(values), sessionDir(log, values, found));
      mkdirSync(out, { recursive: true });
      const file = join(out, format === 'json' ? 'records.json' : 'records.jsonl');
      writeFileSync(file, format === 'json' ? JSON.stringify(records, null, 2) : records.map((r) => JSON.stringify(r)).join('\n') + '\n');
      process.stdout.write(`wrote ${records.length} record(s) to ${file}\n${CONTENT_WARNING}\n`);
    } else {
      const out = join(outRoot(values), sessionDir(log, values, found));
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
      process.stdout.write(`\n${CONTENT_WARNING}\n`);
    }
  }
  for (const warning of [...(log.warnings ?? []), ...warnings, ...(profile?.warnings ?? [])]) process.stderr.write(`agent_reqdump: ${warning}\n`);
}

const sessionDir = (log, values, found) => (log.header?.id ?? basename(found?.dir ?? values.path ?? values.zip ?? 'session')).replace(/^session-/, '').slice(0, 12);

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
  else if (command === 'search') searchCmd(values, arg);
  else if (command === 'show') show(values, arg);
  else if (command === 'extract') extract(values, arg);
  else die(`unknown command "${command}"\n\n${HELP}`);
}

main();
