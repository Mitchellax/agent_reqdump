import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractRequests, selectRecords } from '../src/dsh/extract.mjs';
import { loadLogBuffer } from '../src/dsh/log.mjs';
import { normalizeSurfaceNode, SurfaceProjector } from '../src/dsh/surface.mjs';
import { sampleSessionV0, sampleSessionV3, sampleSessionV4, surface, ev, text, toLogText } from './fixtures.mjs';

test('v4: one record per dispatched step, input is the surface at dispatch', () => {
  const { records, warnings } = extractRequests(sampleSessionV4());
  const conv = records.filter((r) => r.kind === 'conversation');
  assert.equal(conv.length, 3);
  assert.equal(warnings.length, 0);
  const [s1, s2, s3] = conv;
  // `user/message` data is the message itself; content and source must survive normalization
  assert.equal(s1.request.messages[1].content[0].text, 'hello');
  assert.equal(s1.request.messages[1].source.kind, 'user');
  assert.deepEqual(s1.request.messages.map((m) => m.role), ['system', 'user']);
  assert.equal(s1.request.systemPrefix, 'SYSTEM PROMPT');
  assert.equal(s1.request.config.reasoningEffort, 'low');
  assert.equal(s1.request.tools.length, 1);
  assert.equal(s1.route.provider, 'p');
  assert.equal(s1.response.finish, 'tool-calls');
  assert.equal(s1.response.usage.inputTokens, 10);
  assert.deepEqual(s2.request.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool']);
  assert.equal(s2.response.attempts.length, 1);
  assert.equal(s2.response.attempts[0].failure.code, 'SERVER');
  assert.equal(s2.response.finish, 'stop');
  assert.equal(s3.route.model, 'm2');
  assert.equal(s3.request.tools.length, 2);
  assert.equal(s3.seq.stepStart, s3.seq.dispatch - 3);
  assert.equal(records.filter((r) => r.kind === 'auxiliary')[0].aux, 'title');
  assert.ok(s2.fidelity.notes.some((n) => n.includes('failed/cancelled attempt')));
});

test('v3: flat tool results normalize to tool role and replace ranges are positional', () => {
  const sample = sampleSessionV3();
  const { records, warnings } = extractRequests(sample);
  assert.equal(warnings.length, 0);
  const conv = records.filter((r) => r.kind === 'conversation');
  assert.equal(conv.length, 3);
  // step 1.2 was dispatched after the flat tool result: it is a tool-role message
  assert.equal(conv[1].request.messages.at(-1).role, 'tool');
  assert.equal(conv[1].request.messages.at(-1).toolCallId, 'c1');
  assert.equal(conv[1].request.messages.at(-1).content[0].text, 'BIG');
  // step 1.3: the pruned result (seq 11) sits at the old position of seq 6, i.e. before
  // the step-1.2 reply (seq 9), so the positional range question..pruned keeps seq 9.
  // A naive seq comparison would also drop seq 9, which the model did see.
  const roles = conv[2].request.messages.map((m) => `${m.role}#${m.seq}`);
  assert.deepEqual(roles, [`system#2`, `user#${sample.summarySeq}`, 'assistant#9']);
  assert.equal(conv[2].request.messages[1].content[0].text, 'SUMMARY');
  assert.equal(records.find((r) => r.aux === 'compaction').fidelity.level, 'metadata');
});

test('v0: system prompt comes from request/header', () => {
  const { records } = extractRequests(sampleSessionV0());
  const [r] = records.filter((x) => x.kind === 'conversation');
  assert.equal(r.request.headerSystem, 'OLD SYSTEM');
  assert.equal(r.request.systemPrefix, 'OLD SYSTEM');
  assert.equal(r.request.adapterDefaults.maxTokens, true);
});

test('a step without an assistant event is reported, not extracted', () => {
  const log = sampleSessionV4();
  log.events = log.events.filter((e) => e.type !== 'assistant/message' || e.data.step !== 1 || e.data.turn !== 2);
  const { records, warnings } = extractRequests(log);
  assert.equal(records.filter((r) => r.kind === 'conversation').length, 2);
  assert.ok(warnings.some((w) => w.includes('never dispatched')));
});

test('surface projector: positional replace, seq fallback, cited-node check', () => {
  const p = new SurfaceProjector();
  const a = surface('user/message', { role: 'user', content: text('a') });
  const b = surface('user/message', { role: 'user', content: text('b') });
  const c = surface('user/message', { role: 'user', content: text('c') });
  for (const e of [a, b, c]) p.apply(e);
  const r = { ...ev('user/message', { role: 'user', content: text('r') }), surfaceOp: { op: 'replace', startSeq: a.seq, endSeq: c.seq }, sourceEventSeqs: [a.seq, b.seq, c.seq] };
  p.apply(r);
  assert.deepEqual(p.snapshot().map((n) => n.seq), [r.seq]);
  assert.equal(p.warnings.length, 0);
  const orphan = { ...ev('user/message', { role: 'user', content: text('x') }), surfaceOp: { op: 'replace', startSeq: 99, endSeq: 100 } };
  p.apply(orphan);
  assert.equal(p.warnings.length, 1);
  assert.ok(p.warnings[0].includes('fell back to seq range'));
  assert.deepEqual(p.snapshot().map((n) => n.seq), [r.seq, orphan.seq]);
  // v0 spelling of the replace endpoints
  const v0 = { ...ev('user/message', { role: 'user', content: text('v0') }), surfaceOp: { op: 'replace', start: r.seq, end: r.seq }, sourceEventSeqs: [r.seq] };
  p.apply(v0);
  assert.deepEqual(p.snapshot().map((n) => n.seq), [v0.seq, orphan.seq]);
});

test('normalizes v3 tool-result blocks', () => {
  const node = normalizeSurfaceNode({ type: 'tool/result', seq: 1, time: 0, data: { message: { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c', content: [{ type: 'text', text: 'x' }], isError: true }], source: { kind: 'tool', callId: 'c' } } } });
  assert.equal(node.role, 'tool');
  assert.equal(node.toolCallId, 'c');
  assert.equal(node.isError, true);
  assert.equal(node.content[0].text, 'x');
});

test('selectRecords: last turns, last steps, explicit step', () => {
  const { records } = extractRequests(sampleSessionV4());
  const turns = (list) => list.filter((r) => r.kind === 'conversation').map((r) => `${r.turn}.${r.step}`);
  assert.deepEqual(turns(selectRecords(records, { lastTurns: 1 })), ['2.1']);
  assert.deepEqual(turns(selectRecords(records, { lastSteps: 2 })), ['1.2', '2.1']);
  assert.deepEqual(turns(selectRecords(records, { turn: 1, step: 2 })), ['1.2']);
  assert.deepEqual(selectRecords(records, { kinds: 'all' }).map((r) => r.kind), ['auxiliary', 'conversation', 'conversation', 'conversation']);
});

test('loadLogBuffer: torn tail and seq gaps are reported, not fatal', () => {
  const log = sampleSessionV4();
  const textLog = toLogText(log);
  const torn = loadLogBuffer(Buffer.from(textLog.slice(0, -20)));
  assert.equal(torn.events.length, log.events.length - 1);
  const gapped = loadLogBuffer(Buffer.from(toLogText(log).split('\n').filter((l) => l && JSON.parse(l).seq !== 3).join('\n') + '\n'));
  assert.ok(gapped.warnings.some((w) => w.includes('non-contiguous')));
  assert.throws(() => loadLogBuffer(Buffer.from('not json\n')), /header/);
});
