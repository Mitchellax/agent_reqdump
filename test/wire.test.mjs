import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractRequests } from '../src/dsh/extract.mjs';
import { readProfile, routeFor, parseYamlSubset } from '../src/dsh/profile.mjs';
import { toAnthropicMessages } from '../src/wire/anthropic-messages.mjs';
import { buildWire, endpoint } from '../src/wire/index.mjs';
import { toOpenAiChat } from '../src/wire/openai-chat.mjs';
import { sampleSessionV0, sampleSessionV4 } from './fixtures.mjs';

const conv = (log) => extractRequests(log).records.filter((r) => r.kind === 'conversation');

test('anthropic messages: system, tool_use/tool_result ordering, effort and max_tokens', () => {
  const [s1, s2] = conv(sampleSessionV4());
  const wire = toAnthropicMessages(s1, { url: 'https://x/anthropic/v1/messages' });
  assert.equal(wire.body.system, 'SYSTEM PROMPT');
  assert.equal(wire.body.thinking.type, 'enabled');
  assert.deepEqual(wire.body.output_config, { effort: 'low' });
  assert.equal(wire.body.max_tokens, 256000);
  assert.deepEqual(wire.body.tools[0], { name: 'read', description: 'read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } });
  const wire2 = toAnthropicMessages(s2);
  assert.deepEqual(wire2.body.messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.deepEqual(wire2.body.messages[1].content[0], { type: 'tool_use', id: 'c1', name: 'read', input: { path: 'a.txt' } });
  assert.deepEqual(wire2.body.messages[2].content[0], { type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: 'FILE CONTENT' }], is_error: false });
  assert.equal(wire.headers['x-api-key'], '$DEEPSEEK_API_KEY');
  assert.equal(wire.headers['anthropic-version'], '2023-06-01');
  assert.equal(wire.fidelity.exact, true);
});

test('anthropic messages: off effort disables thinking, malformed tool args become {}', () => {
  const log = sampleSessionV4();
  const [, s2] = conv(log);
  const wire = toAnthropicMessages({ ...s2, request: { ...s2.request, config: { ...s2.request.config, reasoningEffort: 'off' } } });
  assert.deepEqual(wire.body.thinking, { type: 'disabled' });
  assert.equal(wire.body.output_config, undefined);
  const bad = toAnthropicMessages({ ...s2, request: { ...s2.request, messages: s2.request.messages.map((m) => (m.role === 'assistant' ? { ...m, content: [{ type: 'tool-call', id: 'x', name: 'n', arguments: '{bad' }] } : m)) } });
  const toolUse = bad.body.messages.flatMap((m) => m.content).find((b) => b.type === 'tool_use');
  assert.deepEqual(toolUse.input, {});
});

test('openai chat: system-reminder wrapping, reasoning_content via replay signature, tool grouping', () => {
  const [s1, s2, s3] = conv(sampleSessionV4());
  const wire = toOpenAiChat(s1, { provider: 'p', baseUrl: 'https://gw.example/v1', url: 'https://gw.example/v1/chat/completions' });
  assert.equal(wire.body.model, 'm');
  assert.equal(wire.body.stream, true);
  assert.deepEqual(wire.body.stream_options, { include_usage: true });
  assert.equal(wire.body.store, false);
  assert.equal(wire.body.max_completion_tokens, undefined);
  assert.equal(wire.body.reasoning_effort, undefined, 'model does not declare reasoning');
  assert.equal(wire.body.messages[0].role, 'system');
  assert.equal(wire.body.messages[0].content, 'SYSTEM PROMPT');
  assert.deepEqual(wire.body.messages[1], { role: 'user', content: 'hello' });
  assert.equal(wire.headers.authorization, 'Bearer $API_KEY');
  const wire2 = toOpenAiChat(s2, { provider: 'p', baseUrl: 'https://gw.example/v1' });
  assert.deepEqual(wire2.body.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool']);
  assert.equal(wire2.body.messages[2].content, null);
  assert.deepEqual(wire2.body.messages[2].tool_calls, [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } }]);
  assert.deepEqual(wire2.body.messages[3], { role: 'tool', content: 'FILE CONTENT', tool_call_id: 'c1' });
  assert.deepEqual(wire2.body.tools[0].function.name, 'read');
  const wire3 = toOpenAiChat(s3, { provider: 'p', baseUrl: 'https://gw.example/v1' });
  assert.equal(wire3.body.tools.length, 1, 'deferred tools are not sent');
  const wireWithReasoning = toOpenAiChat(s3, { provider: 'p', baseUrl: 'https://gw.example/v1', modelReasoning: true, defaultReasoningEffort: 'high' });
  assert.equal(wireWithReasoning.body.reasoning_effort, 'high');
  assert.equal(wireWithReasoning.fidelity.exact, true);
});

test('openai chat: a later system message becomes a user system-reminder; max_tokens only when configured', () => {
  const [r] = conv(sampleSessionV4());
  const withLater = { ...r, request: { ...r.request, messages: [...r.request.messages, { seq: 99, role: 'system', content: [{ type: 'text', text: 'LATER </system-reminder>' }] }], config: { ...r.request.config, maxTokens: 4096 } } };
  const wire = toOpenAiChat(withLater, { provider: 'p', baseUrl: 'https://api.deepseek.com/v1' });
  assert.equal(wire.body.max_tokens, 4096, 'deepseek.com routes use max_tokens');
  assert.equal(wire.body.messages.at(-1).role, 'user');
  assert.equal(wire.body.messages.at(-1).content, '<system-reminder>\nLATER <\\/system-reminder>\n</system-reminder>');
});

test('endpoint joining mirrors the adapters', () => {
  assert.equal(endpoint('https://api.deepseek.com/anthropic/', 'anthropic-messages'), 'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(endpoint('https://gw/v1', 'anthropic-messages'), 'https://gw/v1/messages');
  assert.equal(endpoint('https://gw/v1/', 'openai-completions'), 'https://gw/v1/chat/completions');
});

test('buildWire picks the protocol from the profile route or the replay state', () => {
  const profile = {
    providers: { p: { api: 'openai-completions', baseURL: 'https://gw.example/v1', apiKeyEnv: 'P_KEY', models: [{ id: 'm', reasoningEfforts: { off: null, high: 'high' } }] } },
    deepseek: { baseURL: 'https://api.deepseek.com/anthropic', apiKeyEnv: 'DS_KEY', models: [] },
  };
  const [s1] = conv(sampleSessionV4());
  const { wire } = buildWire(s1, { profile });
  assert.equal(wire.protocol, 'openai-completions');
  assert.equal(wire.url, 'https://gw.example/v1/chat/completions');
  assert.equal(wire.headers.authorization, 'Bearer $P_KEY');
  assert.equal(wire.body.reasoning_effort, 'low');
  const [v0] = conv(sampleSessionV0());
  const ds = buildWire(v0, { profile });
  assert.equal(ds.wire.adapter, 'deepseek');
  assert.equal(ds.wire.url, 'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(ds.wire.body.system, 'OLD SYSTEM');
  assert.equal(ds.wire.body.max_tokens, 256000);
  assert.equal(buildWire(s1, { protocol: 'openai-responses' }).reason.includes('not implemented'), true);
  assert.equal(buildWire({ ...s1, kind: 'auxiliary' }).wire, undefined);
});

const PATCH = `# comment
- id: ui-theme
  name: "@deepseek-ai/dsh-client-ui-theme"
  config:
    preference: dark
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      huawei-huoshan:
        apiKeyEnv: HUAWEI_KEY
        api: openai-completions
        baseURL: https://gw.example/v1
        compat:
          thinkingFormat: deepseek
        models:
          - id: glm-5.3
            name: GLM 5.3
            reasoningEfforts:
              off:
              high: high
      zai:
        apiKeyEnv: ZAI_API_KEY
- id: llm-deepseek
  name: "@deepseek-ai/dsh-llm-deepseek-api-key"
  config:
    reasoningEffort: high
    maxTokens: 256000
    models:
      - id: deepseek-v4-flash
        contextWindow: 1000000
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: huawei-huoshan
    model: zhipu/glm-5.4
`;

test('profile: parses the DSH patch YAML subset and resolves routes', () => {
  const entries = parseYamlSubset(PATCH);
  assert.equal(entries.length, 4);
  assert.equal(entries[0].config.preference, 'dark');
  assert.deepEqual(entries[1].config.providers['huawei-huoshan'].models[0], { id: 'glm-5.3', name: 'GLM 5.3', reasoningEfforts: { off: null, high: 'high' } });
  const profile = { providers: entries[1].config.providers, deepseek: { ...entries[2].config }, defaultModel: entries[3].config };
  const route = routeFor(profile, 'huawei-huoshan');
  assert.equal(route.api, 'openai-completions');
  assert.equal(route.baseUrl, 'https://gw.example/v1');
  assert.deepEqual(route.compat, { thinkingFormat: 'deepseek' });
  const deepseek = routeFor(profile, 'deepseek-official');
  assert.equal(deepseek.baseUrl, 'https://api.deepseek.com/anthropic');
  assert.equal(deepseek.defaultReasoningEffort, 'high');
  assert.equal(routeFor(profile, 'nope').unknown, true);
  assert.equal(typeof readProfile, 'function');
});
