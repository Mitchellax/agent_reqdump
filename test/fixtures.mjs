// Synthetic DSH session logs for tests. No real session material lives here.

import { zstdCompressSync } from 'node:zlib';

let seq = 0;
let clock = 1_700_000_000_000;

export function resetFixture() {
  seq = 0;
  clock = 1_700_000_000_000;
}

export function ev(type, data, extra = {}) {
  seq += 1;
  clock += 7;
  return { type, seq: seq - 1, time: clock, data, ...extra };
}

export function surface(type, data, extra = {}) {
  return ev(type, data, { surfaceOp: 'append', ...extra });
}

export function replace(type, data, startSeq, endSeq, sourceEventSeqs = []) {
  return ev(type, data, { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs });
}

export function text(t) {
  return [{ type: 'text', text: t }];
}

export function header(config, tools = []) {
  return ev('request/header', { header: { config, ...(tools.length ? { tools } : {}) }, reason: 'initial' });
}

export function stream(reason, extra = {}) {
  return [
    { type: 'chunk', time: clock, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
    { type: 'chunk', time: clock, chunk: { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } },
    { type: 'chunk', time: clock, chunk: { type: 'finish', reason, ...extra } },
  ];
}

export function assistantMsg(content, source = { kind: 'model', provider: 'p', model: 'm' }, reason = { kind: 'stop' }, extra = {}) {
  return surface('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content, source, id: `a${seq}` }, stream: stream(reason, extra), usage: { inputTokens: 10, outputTokens: 5 } });
}

export function toolResult(callId, contentText, extra = {}) {
  return surface('tool/result', { turn: 1, step: 1, message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: text(contentText), isError: false, id: `t${seq}` } }, { sourceEventSeqs: [], ...extra });
}

/** A two-turn v4 session: turn 1 has a tool round, turn 2 a failed attempt then a settled reply. */
export function sampleSessionV4() {
  resetFixture();
  const events = [
    ev('permission/preset', { preset: 'workspace-write' }),
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    surface('system/message', { turn: 1, step: 1, message: { role: 'system', content: text('SYSTEM PROMPT'), source: { kind: 'system-prompt' }, id: 's0' } }),
    surface('user/message', { message: { role: 'user', content: text('hello'), source: { kind: 'user' }, id: 'u0' } }),
    header({ provider: 'p', model: 'm', reasoningEffort: 'low' }, [{ name: 'read', description: 'read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }]),
    ev('request/context', { provider: 'p', model: 'm', contextWindow: 200000 }),
    ev('session/title-llm-request', { titleProvider: 'x', messageSeqs: [4], route: { provider: 'p', model: 'm' }, system: 'title', messages: [{ role: 'user', content: text('hello') }], maxTokens: 100 }),
    assistantMsg([{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"a.txt"}' }], undefined, { kind: 'tool-calls' }),
    ev('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{"path":"a.txt"}' }),
    toolResult('c1', 'FILE CONTENT'),
    ev('step/end', { turn: 1, step: 1 }),
    ev('step/start', { turn: 1, step: 2 }),
    ev('assistant/attempt', { turn: 1, step: 2, stream: stream({ kind: 'error', failure: { message: 'boom', code: 'SERVER' } }) }),
    ev('llm/retry', { attempt: 1 }),
    assistantMsg([{ type: 'text', text: 'done' }]),
    ev('step/end', { turn: 1, step: 2 }),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev('turn/start', { turn: 2 }),
    ev('step/start', { turn: 2, step: 1 }),
    surface('user/message', { message: { role: 'user', content: text('again'), source: { kind: 'user' }, id: 'u1' } }),
    header({ provider: 'p', model: 'm2' }, [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }, { name: 'grep', description: 'search', parameters: { type: 'object' }, deferLoading: true }]),
    ev('assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'thinking' }, { type: 'text', text: 'ok' }], source: { kind: 'model', provider: 'p', model: 'm2', replayState: { response: { kind: 'pi-ai', version: 2, api: 'openai-completions' }, blocks: [{ type: 'reasoning', thinkingSignature: 'reasoning_content' }, { type: 'text' }] } }, id: 'a9' }, stream: stream({ kind: 'stop' }), usage: { inputTokens: 20, outputTokens: 2 } }, { surfaceOp: 'append' }),
    ev('step/end', { turn: 2, step: 1 }),
    ev('turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ];
  return { header: { type: 'session', version: 4, id: 'session-test', createdAt: clock, cwd: 'D:\\proj', isSeeded: false, delegationDepth: 0 }, events };
}

/** v3 layout: tool results are user-role messages with `tool-result` blocks; compaction replaces a positional range. */
export function sampleSessionV3() {
  resetFixture();
  const events = [
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    surface('system/message', { turn: 1, step: 1, message: { role: 'system', content: text('SYS'), source: { kind: 'system-prompt' }, id: 's' } }),
    surface('user/message', { message: { role: 'user', content: text('q1'), source: { kind: 'user' }, id: 'u' } }),
    header({ provider: 'p', model: 'm' }, []),
    assistantMsg([{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }], undefined, { kind: 'tool-calls' }),
    surface('tool/result', { turn: 1, step: 1, message: { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c1', content: text('BIG'), isError: false }], source: { kind: 'tool', callId: 'c1' }, id: 't' } }, { sourceEventSeqs: [5] }),
    ev('step/end', { turn: 1, step: 1 }),
    ev('step/start', { turn: 1, step: 2 }),
    ev('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: text('saw the big result'), source: { kind: 'model', provider: 'p', model: 'm' }, id: 'a1' }, stream: stream({ kind: 'stop' }) }, { surfaceOp: 'append' }),
    ev('step/end', { turn: 1, step: 2 }),
    ev('step/start', { turn: 1, step: 3 }),
  ];
  // the pruner replaces the big result (now at the same position under a later seq)
  const big = events[6];
  events.push(replace('tool/result', { turn: 1, step: 1, message: { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c1', content: text('PRUNED'), isError: false }], source: { kind: 'tool', callId: 'c1' }, id: 't2' } }, big.seq, big.seq, [big.seq]));
  const pruned = events.at(-1);
  // compaction replaces the positional range from the question through the pruned result
  const question = events[3];
  events.push(replace('user/message', { message: { role: 'user', content: text('SUMMARY'), source: { kind: 'user' }, id: 'sum' } }, question.seq, pruned.seq, [question.seq, events[4].seq, events[5].seq, pruned.seq]));
  const summary = events.at(-1);
  events.push(
    ev('compaction/summary', { compactionId: 'c', turn: 1, summary: text('SUMMARY'), llmStreamCall: true, provider: 'p', model: 'm', maxTokens: 4096 }),
    ev('assistant/message', { turn: 1, step: 3, message: { role: 'assistant', content: text('after'), source: { kind: 'model', provider: 'p', model: 'm' }, id: 'a' }, stream: stream({ kind: 'stop' }) }, { surfaceOp: 'append' }),
    ev('step/end', { turn: 1, step: 3 }),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  );
  return { header: { type: 'session', version: 3, id: 'session-v3', createdAt: clock, cwd: 'D:\\proj', isSeeded: false, delegationDepth: 0 }, events, summarySeq: summary.seq };
}

/** v0 layout: the system prompt lives in request/header. */
export function sampleSessionV0() {
  resetFixture();
  const events = [
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    surface('user/message', { message: { role: 'user', content: text('hi'), source: { kind: 'user' }, id: 'u' } }),
    ev('request/header', { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-flash', maxTokens: 256000, reasoningEffort: 'high' }, adapterDefaults: { reasoningEffort: true, maxTokens: true }, system: 'OLD SYSTEM', tools: [{ name: 'read', description: 'r', parameters: { type: 'object' } }] }, reason: 'initial' }),
    ev('request/context', { provider: 'deepseek-official', model: 'deepseek-v4-flash', contextWindow: 1000000 }),
    ev('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: text('ok'), source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' }, id: 'a' }, stream: stream({ kind: 'stop' }) }, { surfaceOp: 'append' }),
    ev('step/end', { turn: 1, step: 1 }),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
  return { header: { type: 'session', version: 0, id: 'session-v0', createdAt: clock, cwd: 'D:\\proj', delegationDepth: 0 }, events };
}

/** Encode a log as JSONL text (header line + one line per event). */
export function toLogText(log) {
  return [log.header, ...log.events].map((e) => JSON.stringify(e)).join('\n') + '\n';
}

/** Encode a log as DSH's physical form: one checksummed zstd frame for the header, one per batch of `batch` events. */
export function toZstdFrames(log, batch = 3) {
  const frames = [zstdCompressSync(Buffer.from(`${JSON.stringify(log.header)}\n`))];
  for (let i = 0; i < log.events.length; i += batch) {
    frames.push(zstdCompressSync(Buffer.from(log.events.slice(i, i + batch).map((e) => JSON.stringify(e)).join('\n') + '\n')));
  }
  return Buffer.concat(frames);
}
