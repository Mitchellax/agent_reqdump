import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { snippets } from '../src/wire/replay.mjs';

const here = dirname(fileURLToPath(import.meta.url));

function pythonBin() {
  for (const bin of ['python', 'python3']) {
    if (spawnSync(bin, ['--version'], { encoding: 'utf8' }).status === 0) return bin;
  }
  return null;
}

// One SSE server per test on an ephemeral port; `handler` writes the response.
async function withServer(handler, fn) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}/v1/test`);
  } finally {
    server.close();
  }
}

function writeCase(dir, wire) {
  mkdirSync(dir, { recursive: true });
  const bodyName = 'turn-1.step-1.body.json';
  writeFileSync(join(dir, bodyName), JSON.stringify(wire.body, null, 2));
  const scriptPath = join(dir, 'turn-1.step-1.replay.py');
  writeFileSync(scriptPath, snippets(wire, bodyName).python);
  return scriptPath;
}

// Async spawn on purpose: spawnSync would block this process's event loop, and
// the SSE server under test lives in it — the client would deadlock.
function runPython(scriptPath) {
  const bin = pythonBin();
  if (!bin) throw new Error('no python on PATH');
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [scriptPath], { encoding: 'utf8' });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('python timed out after 60s'));
    }, 60000);
    child.stdout.on('data', (data) => {
      out += data;
    });
    child.stderr.on('data', (data) => {
      err += data;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`python failed: ${err}`));
      else resolve(JSON.parse(out.slice(out.indexOf('{'))));
    });
  });
}

test('generated python: protocol selection and body wiring', () => {
  const openai = snippets({ api: 'openai-chat', protocol: 'openai-completions', url: 'https://gw/v1/chat/completions', headers: { authorization: 'Bearer $K', traceparent: 'dropped' }, body: { stream: true } }, 'turn-1.step-1.body.json');
  assert.match(openai.python, /PROTOCOL = "openai-completions"/);
  assert.match(openai.python, /"turn-1\.step-1\.body\.json"/);
  assert.equal(openai.python.includes('traceparent'), false);
  assert.match(openai.curl, /prefer \.replay\.py/);
  const anthropic = snippets({ api: 'anthropic-messages', url: 'https://x/anthropic/v1/messages', headers: {}, body: {} }, 'b.body.json');
  assert.match(anthropic.python, /PROTOCOL = "anthropic-messages"/);
  assert.match(anthropic.python, /assemble_anthropic/);
  assert.match(openai.python, /assemble_openai/);
});

test('openai SSE stream is assembled back into a non-streaming response', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunks = [
      { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { reasoning_content: 'think ' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: 'Hello ' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: 'world' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'read', arguments: '{"pa' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "th\":\"a\"}" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } } },
    ];
    for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  }, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-reqdump-replay-'));
    try {
      const script = writeCase(dir, { api: 'openai-chat', protocol: 'openai-completions', url, headers: { authorization: 'Bearer $K' }, body: { model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] } });
      const assembled = await runPython(script);
      const message = assembled.choices[0].message;
      assert.equal(message.content, 'Hello world');
      assert.equal(message.reasoning_content, 'think ');
      assert.equal(message.tool_calls[0].id, 'c1');
      assert.equal(message.tool_calls[0].function.name, 'read');
      assert.equal(message.tool_calls[0].function.arguments, '{"path":"a"}');
      assert.equal(assembled.choices[0].finish_reason, 'tool_calls');
      assert.equal(assembled.usage.prompt_tokens, 10);
      assert.equal(assembled.agent_reqdump.sse_chunks, 8);
      assert.deepEqual(assembled.agent_reqdump.unmapped_delta_keys, []);
      assert.equal(assembled.agent_reqdump.first_token_ms !== null, true);
      assert.ok(readFileSync(join(dir, 'turn-1.step-1.response.json'), 'utf8').includes('Hello world'));
      assert.match(readFileSync(join(dir, 'turn-1.step-1.sse.txt'), 'utf8'), /\[DONE\]/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('anthropic SSE stream assembles text, tool_use input, stop_reason, and usage', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const events = [
      ['message_start', { type: 'message_start', message: { id: 'msg_1', model: 'm', usage: { input_tokens: 7 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } }],
      ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'read' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"a":1}' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 1 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }],
      ['message_stop', { type: 'message_stop' }],
    ];
    for (const [event, payload] of events) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    }
    res.end();
  }, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-reqdump-replay-'));
    try {
      const script = writeCase(dir, { api: 'anthropic-messages', url, headers: { 'x-api-key': '$K' }, body: { model: 'm', stream: true, messages: [] } });
      const assembled = await runPython(script);
      assert.equal(assembled.type, 'message');
      assert.equal(assembled.content[0].text, 'Hi');
      assert.deepEqual(assembled.content[1].input, { a: 1 });
      assert.equal(assembled.stop_reason, 'tool_use');
      assert.equal(assembled.usage.input_tokens, 7);
      assert.equal(assembled.usage.output_tokens, 9);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('a stream cut mid-way still assembles its prefix and flags the truncation', async () => {
  await withServer((req, res) => {
    // A declared content-length larger than what we send makes the cut deterministic:
    // the client always hits an incomplete read instead of a clean EOF.
    res.writeHead(200, { 'content-type': 'text/event-stream', 'content-length': '5000' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hello ' }, finish_reason: null }] })}\n\n`);
    setTimeout(() => res.socket.destroy(), 40);
  }, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-reqdump-replay-'));
    try {
      await sleep(10);
      const script = writeCase(dir, { api: 'openai-chat', protocol: 'openai-completions', url, headers: {}, body: { model: 'm', stream: true, messages: [] } });
      const assembled = await runPython(script);
      assert.equal(assembled.choices[0].message.content, 'Hello ');
      assert.equal(assembled.agent_reqdump.truncated_stream, true, 'no [DONE] marker must flag truncation even on a clean EOF');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('a gateway that ignores stream:true is reported, and HTTP errors keep their body', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'x', choices: [{ message: { role: 'assistant', content: 'plain' }, finish_reason: 'stop' }] }));
  }, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-reqdump-replay-'));
    try {
      const script = writeCase(dir, { api: 'openai-chat', protocol: 'openai-completions', url, headers: {}, body: { model: 'm', stream: true, messages: [] } });
      const assembled = await runPython(script);
      assert.match(assembled.agent_reqdump_note, /answered non-streaming/);
      assert.equal(assembled.endpoint_response.choices[0].message.content, 'plain');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await withServer((req, res) => {
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'rate limited', code: '429' } }));
  }, async (url) => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-reqdump-replay-'));
    try {
      const script = writeCase(dir, { api: 'openai-chat', protocol: 'openai-completions', url, headers: {}, body: { model: 'm', stream: true, messages: [] } });
      const assembled = await runPython(script);
      assert.equal(assembled.agent_reqdump.http_status, 429);
      assert.equal(assembled.error.message, 'rate limited');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
