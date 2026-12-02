import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { searchLog, verdict } from '../src/dsh/search.mjs';
import { text } from './fixtures.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.mjs');
const run = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, DSH_SESSION_ID: '', ...env } });
const NEEDLE = 'unique-bleed-marker-42';
const toLogText = (log) => [log.header, ...log.events].map((x) => JSON.stringify(x)).join('\n') + '\n';

function bledLog() {
  let seq = 0;
  const e = (type, data, extra = {}) => ({ type, seq: seq++, time: 1700000000000 + seq, data, ...extra });
  const events = [
    e('turn/start', { turn: 1 }),
    e('step/start', { turn: 1, step: 1 }),
    e('user/message', { role: 'user', content: text('how do I check the bios version'), source: { kind: 'user' }, id: 'u' }, { surfaceOp: 'append' }),
    e('request/header', { header: { config: { provider: 'p', model: 'm' } }, reason: 'initial' }),
    e('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: text(`用户让我写两个版本的文档 ${NEEDLE} ok`), source: { kind: 'model', provider: 'p', model: 'm' }, id: 'a' }, stream: [] }, { surfaceOp: 'append' }),
    e('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'grep', arguments: `{"pattern":"${NEEDLE}"}` }),
    e('step/end', { turn: 1, step: 1 }),
    e('turn/start', { turn: 2 }),
    e('step/start', { turn: 2, step: 1 }),
    e('user/message', { role: 'user', content: text(`recalled: ${NEEDLE}`), source: { kind: 'plugin' }, id: 'u2' }, { surfaceOp: 'append' }),
    e('assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: text('clean reply'), source: { kind: 'model', provider: 'p', model: 'm' }, id: 'a2' }, stream: [] }, { surfaceOp: 'append' }),
    e('turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ];
  return { header: { type: 'session', version: 4, id: 'session-bleed', createdAt: 1, cwd: 'D:\\p', isSeeded: false, delegationDepth: 0 }, events };
}

test('searchLog classifies input vs model output with coordinates only', () => {
  const { matches, inInput, inOutput, inAux } = searchLog(bledLog(), NEEDLE);
  assert.equal(matches.length, 3);
  // user/message data carries no turn/step in real logs (they are request-only inputs)
  assert.deepEqual(inInput.map((m) => [m.type, m.sourceKind, m.turn]), [['user/message', 'plugin', null]]);
  assert.deepEqual(inOutput.map((m) => m.type).sort(), ['assistant/message', 'tool/call']);
  assert.equal(inAux.length, 0);
  const turn2 = searchLog(bledLog(), NEEDLE, { turn: 2 });
  assert.deepEqual(turn2.inInput.map((m) => m.seq), []);
  assert.equal(turn2.inOutput.length, 0);
});

test('verdict names the responsible channel', () => {
  assert.match(verdict({ inInput: [{ sourceKind: 'plugin' }], inOutput: [], inAux: [] }), /injected by DSH subsystems/);
  assert.match(verdict({ inInput: [{ sourceKind: 'plugin' }], inOutput: [], inAux: [] }), /plugin/);
  assert.match(verdict({ inInput: [{ sourceKind: 'user' }], inOutput: [], inAux: [] }), /human\/injected user message/);
  assert.match(verdict({ inInput: [], inOutput: [{}], inAux: [] }), /model service \(cache\/batching bleed\)/);
  assert.match(verdict({ inInput: [], inOutput: [], inAux: [] }), /no match anywhere/);
});

test('cli search prints coordinates and the verdict, but never the text', () => {
  const home = mkdtempSync(join(process.env.TEMP ?? '/tmp', 'agent-reqdump-search-'));
  try {
    const dir = join(home, 'sessions', '--D-p--', 'session-bleed');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.jsonl'), toLogText(bledLog()));
    const r = run(['search', NEEDLE, '--home', home]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /input\s+9\s+user\/message\s+user\s+plugin\s+-\s+1/);
    assert.match(r.stdout, /model\s+4\s+assistant\/message/);
    assert.match(r.stdout, /injected by DSH subsystems/);
    assert.equal(r.stdout.includes(NEEDLE), false, 'the searched text must not be echoed');
    const missing = run(['search', 'not-there-anywhere', '--home', home]);
    assert.match(missing.stdout, /no match anywhere/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
