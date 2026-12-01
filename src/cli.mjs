#!/usr/bin/env node
// agent_reqdump CLI: locate a DSH session, rebuild its last model requests, and
// write replay artifacts (record, wire body, curl/PowerShell/python snippets).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { extractRequests, selectRecords } from './dsh/extract.mjs';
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
  --kind <k>            conversation | auxiliary | all (default conversation)
  --wire <mode>         auto | anthropic-messages | openai-chat | none (default auto)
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
        last: { type: 'string' }, steps: { type: 'string' }, turn: { type: 'string' }, step: { type: 'string' }, kind: { type: 'string' },
        wire: { type: 'string' }, 'base-url': { type: 'string' }, 'no-stream': { type: 'boolean' }, out: { type: 'string' }, format: { type: 'string' },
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

function usageText(response) {
  const u = response?.usage;
  return u ? `${u.inputTokens ?? 0}${u.cacheReadTokens ? `(+${u.cacheReadTokens} cached)` : ''}/${u.outputTokens ?? 0}` : '-';
}

function table(records) {
  const rows = records.filter((r) => r.kind === 'conversation').map((r) => [
    `${r.turn}.${r.step}`,
    `${r.route.provider ?? '-'}/${r.route.model ?? '-'}`,
    r.wire?.protocol ?? r.wireBlocked ?? 'logical',
    String(r.request.messages.length),
    String(r.request.tools.length),
    String(r.request.stats.approxChars),
    r.response?.finish ?? (r.response?.failure ? `error:${r.response.failure.code}` : r.response?.attempts?.length ? `unsettled(${r.response.attempts.length} attempt)` : '-'),
    usageText(r.response),
    fmtTime(r.time.request),
  ]);
  process.stdout.write(`${['step', 'provider/model', 'wire', 'msgs', 'tools', 'chars', 'finish', 'in/out tok', 'request time (UTC)'].map((h, i) => h.padEnd([7, 44, 20, 5, 6, 9, 12, 13, 20][i])).join('  ')}\n`);
  for (const row of rows) process.stdout.write(`${row.map((c, i) => c.padEnd([7, 44, 20, 5, 6, 9, 12, 13, 20][i])).join('  ')}\n`);
  for (const r of records.filter((x) => x.kind === 'auxiliary')) process.stdout.write(`aux   ${r.aux.padEnd(12)} seq=${r.seq.event} ${r.route?.provider ?? '-'}/${r.route?.model ?? '-'} fidelity=${r.fidelity.level}\n`);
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
  const profile = values.wire === 'none' ? null : readProfile({ home, profile: values.profile });
  const { records, warnings } = extractRequests(log);
  if (records.length === 0) die('no dispatched request in this log');
  const kinds = values.kind === 'all' ? 'all' : values.kind === 'auxiliary' ? ['auxiliary'] : [values.kind ?? 'conversation'];
  const selected = selectRecords(records, {
    kinds,
    lastTurns: values.turn === undefined && !values.steps ? Number(values.last ?? 3) : undefined,
    lastSteps: values.steps ? Number(values.steps) : undefined,
    turn: values.turn !== undefined ? Number(values.turn) : undefined,
    step: values.step !== undefined ? Number(values.step) : undefined,
  });
  for (const record of selected) {
    if (record.kind !== 'conversation' || values.wire === 'none') continue;
    const { wire, reason } = buildWire(record, { profile, baseUrl: values['base-url'], stream: !values['no-stream'], protocol: values.wire === 'anthropic-messages' || values.wire === 'openai-chat' ? values.wire : undefined });
    if (wire) record.wire = wire;
    else record.wireBlocked = reason ?? 'none';
  }

  const format = values.format ?? 'files';
  if (format === 'json') {
    process.stdout.write(`${JSON.stringify(selected, null, 2)}\n`);
  } else if (format === 'jsonl') {
    for (const record of selected) process.stdout.write(`${JSON.stringify(record)}\n`);
  } else if (format === 'summary') {
    table(selected);
  } else {
    const out = resolve(values.out ?? 'agent_reqdump-out', (log.header?.id ?? basename(found?.dir ?? values.path ?? values.zip ?? 'session')).replace(/^session-/, '').slice(0, 12));
    mkdirSync(out, { recursive: true });
    const index = [];
    for (const record of selected) {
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
    process.stdout.write(`wrote ${selected.length} record(s) to ${out}\n`);
    table(selected);
    process.stdout.write(`\nWARNING: these files contain the full prompts and tool output of the session. Do not commit them.\n`);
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
