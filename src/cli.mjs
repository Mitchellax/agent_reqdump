#!/usr/bin/env node
// agent_reqdump CLI: locate a DSH session, rebuild its last model requests, and
// write replay artifacts (record, wire body, curl/PowerShell/python snippets).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { recordForStep, scanSession, selectRecords, stepSummary } from './dsh/extract.mjs';
import { listSessionFiles, resolveDshHome, findSessionFile } from './dsh/locate.mjs';
import { loadLogFile, loadLogZip } from './dsh/log.mjs';
import { readProfile } from './dsh/profile.mjs';
import { buildWire } from './wire/index.mjs';
import { snippets } from './wire/replay.mjs';

const HELP = `agent_reqdump — rebuild the model requests behind a DSH session

Usage: agent_reqdump <command> [options]

Commands
  sessions        List session logs under the DSH home (newest first)
  extract         Rebuild requests of one session and write replay files
  show            Print a saved record: --as body|curl|pwsh|python|summary

Options (extract)
  --session <id>        Session id or unique prefix (default: $DSH_SESSION_ID, else newest)
  --path <file>         Load one log file (session[.vN].jsonl or .jsonl.zstd)
  --zip <file>          Load a DSH /export ZIP (root session first)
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

function fmtTime(ms) {
  return ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 19) : '-';
}

function sessions(values, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(values.map((s) => ({ id: s.id, cwd: s.cwd, version: s.version, mtime: s.mtimeMs, createdAt: s.createdAt, size: s.size, origin: s.origin ?? null, parentSession: s.parentSession ?? null, file: s.file })), null, 2)}\n`);
    return;
  }
  process.stdout.write(`${'mtime'.padEnd(20)}  ${'ver'.padEnd(3)}  ${'origin'.padEnd(9)}  id                                       cwd\n`);
  for (const s of values.slice(0, 50)) {
    process.stdout.write(`${fmtTime(s.mtimeMs).padEnd(20)}  ${String(s.version).padEnd(3)}  ${(s.origin ?? '-').padEnd(9)}  ${(s.id ?? s.dirName).padEnd(40)}  ${s.cwd ?? '-'}\n`);
  }
  if (values.length > 50) process.stdout.write(`… ${values.length - 50} more\n`);
}

function loadTarget(values) {
  if (values.zip) {
    const { logs, missing } = loadLogZip(values.zip);
    if (missing) process.stderr.write(`agent_reqdump: ${missing}`);
    return { log: logs[0], extra: logs.slice(1) };
  }
  if (values.path) return { log: loadLogFile(values.path), extra: [] };
  const home = resolveDshHome({ ...process.env, ...(values.home ? { AGENT_REQDUMP_DSH_HOME: values.home } : {}) });
  const id = values.session ?? process.env.DSH_SESSION_ID ?? null;
  const found = findSessionFile(join(home, 'sessions'), { id, cwd: values.cwd });
  if (!found) die(`no session log found under ${join(home, 'sessions')}${id ? ` for id "${id}"` : ''}`);
  return { log: loadLogFile(found.file), extra: [], found };
}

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

function main() {
  const { values, positionals } = parse(process.argv.slice(2));
  const command = positionals[0];
  if (values.help || !command) {
    process.stdout.write(HELP);
    return;
  }
  const home = resolveDshHome({ ...process.env, ...(values.home ? { AGENT_REQDUMP_DSH_HOME: values.home } : {}) });
  if (command === 'sessions') {
    sessions(listSessionFiles(join(home, 'sessions')), values.json);
    return;
  }
  if (command === 'show') {
    const file = positionals[1];
    if (!file) die('show needs a record file');
    const record = JSON.parse(readFileSync(file, 'utf8'));
    const wire = record.wire;
    const as = values.as ?? 'summary';
    if (as === 'body') process.stdout.write(`${JSON.stringify(wire?.body ?? record.captured?.body, null, 2)}\n`);
    else if (as === 'summary') process.stdout.write(`${JSON.stringify(summarize(record), null, 2)}\n`);
    else {
      if (!wire) die('record has no wire form');
      const s = snippets(wire, join(file, '..', basename(file).replace(/\.json$/, ''), 'body.json'));
      process.stdout.write(as === 'curl' ? s.curl : as === 'pwsh' ? s.pwsh : as === 'python' ? s.python : die(`unknown --as ${as}`));
    }
    return;
  }
  if (command !== 'extract') die(`unknown command "${command}"\n\n${HELP}`);

  const { log, found } = loadTarget(values);
  const profile = values.wire === 'none' || values.format === 'summary' ? null : readProfile({ home, profile: values.profile });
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

  const format = values.format ?? 'files';
  if (format === 'summary') {
    table(selected.map((item) => (item.kind === 'conversation' ? stepSummary(log, item) : item)));
  } else {
    const records = selected.map((item) => (item.kind === 'conversation' ? recordForStep(log, item) : item));
    for (const record of records) {
      if (record.kind !== 'conversation' || values.wire === 'none') continue;
      const { wire, reason } = buildWire(record, { profile, baseUrl: values['base-url'], stream: !values['no-stream'], protocol: wireProtocol, systemRole: values['system-role'] });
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
    messages: record.request.messages.map((m) => ({ seq: m.seq, role: m.role, source: m.source?.kind, blocks: (m.content ?? []).map((b) => b.type), chars: JSON.stringify(m.content ?? []).length })),
    response: { finish: record.response?.finish, usage: record.response?.usage, failure: record.response?.failure },
    fidelity: record.fidelity,
    wire: record.wire ? { api: record.wire.api, url: record.wire.url, protocol: record.wire.protocol, fidelity: record.wire.fidelity } : null,
  };
}

main();
