// DeepSeek Messages wire serializer: a faithful port of
// @deepseek-ai/dsh-llm-deepseek src/serialize.ts (0.2.2-rc.3) over a logical
// request. Images embed the imported attachment bytes when an `attachments`
// resolver is supplied; otherwise they degrade to DSH's own handle text.

import { fileHandleText, offloadedImageText, requestImageHandleText } from './handles.mjs';

const DEFAULT_MAX_TOKENS = 256000;
const DEFAULT_EFFORT = 'high';
const EFFORTS = ['off', 'low', 'high', 'max'];

function textOf(blocks) {
  return (blocks ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

function parseToolInput(raw) {
  try {
    const value = JSON.parse(raw);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function replayBlocks(node) {
  const state = node.replayState;
  if (state?.kind === 'deepseek' || state?.response?.kind === 'deepseek-messages' || Array.isArray(state?.blocks)) return state.blocks ?? [];
  return [];
}

function assistantBlocks(node, notes) {
  const replay = replayBlocks(node);
  return (node.content ?? []).flatMap((block, index) => {
    switch (block.type) {
      case 'text':
        return block.text.length === 0 ? [] : { type: 'text', text: block.text };
      case 'reasoning': {
        const signature = replay[index]?.signature;
        return { type: 'thinking', thinking: block.text, ...(signature === undefined ? {} : { signature }) };
      }
      case 'tool-call':
        return { type: 'tool_use', id: block.id, name: block.name, input: parseToolInput(block.arguments) };
      default:
        notes.push(`assistant content block "${block.type}" cannot be represented; dropped`);
        return [];
    }
  });
}

function inputBlocks(blocks, ctx) {
  return (blocks ?? []).flatMap((block) => {
    if (block.type === 'text') return block.text ? [{ type: 'text', text: block.text }] : [];
    if (block.type === 'reasoning' || block.type === 'tool-call') return [];
    if (block.type === 'image') {
      const ref = block.attachment ?? {};
      if (block.offloaded === true) return [{ type: 'text', text: offloadedImageText(ref) }];
      const handle = { type: 'text', text: requestImageHandleText(ref, { width: ref.width, height: ref.height }) };
      const image = ctx.attachments?.image(ref);
      if (!image) {
        ctx.notes.push(`image ${ref.attachmentId ?? '?'} sent as handle text only; its bytes are not in the log (import the /export ZIP to embed it)`);
        return [handle];
      }
      ctx.info.push('images embedded from the imported attachments as inline base64 (the adapter prefers Files API ids); request-preview dimensions are the attachment source dimensions');
      return [handle, { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: Buffer.from(image.data).toString('base64') } }];
    }
    if (block.type === 'file') return [{ type: 'text', text: fileHandleText(block.attachment ?? {}) }];
    ctx.notes.push(`content block "${block.type}" cannot be represented; dropped`);
    return [];
  });
}

/**
 * Build the Messages API body for one logical request.
 * @param {object} record - conversation record from the DSH extractor.
 * @param {object} opts
 *   - `inHistory`: route reads the latest `system` message as the prompt (default from `route.systemPromptUpdate`).
 *   - `defaultMaxTokens`: adapter/connection default when the request omits one.
 *   - `modelMaxTokens`: model-catalog cap when the request omits one.
 *   - `defaultReasoningEffort`: route default effort when the request omits one.
 *   - `thinkingDisabled`: deployment policy locking every request to `off`.
 *   - `stream`: keep SSE streaming (default true).
 */
export function toAnthropicMessages(record, opts = {}) {
  const notes = [];
  const info = [];
  const ctx = { notes, info, attachments: opts.attachments ?? null };
  const { config, adapterDefaults, tools } = record.request;
  const inHistory = opts.inHistory ?? record.route?.systemPromptUpdate === 'in-history';
  const messages = [];
  const systemUpdates = [];
  let historySystem = record.request.headerSystem ?? undefined;
  const flushSystemUpdates = () => {
    if (systemUpdates.length === 0) return;
    if (messages.at(-1)?.role !== 'user') {
      notes.push(`dropped ${systemUpdates.length} system update(s) without a preceding user or tool-result turn`);
      systemUpdates.length = 0;
      return;
    }
    messages.push(...systemUpdates.splice(0));
  };
  for (const node of record.request.messages) {
    if (node.role === 'developer') {
      const content = (node.content ?? []).flatMap((block) => {
        if (block.type === 'text') return block.text.length === 0 ? [] : [{ type: 'text', text: block.text }];
        if (block.type === 'tool-addition') return [{ type: 'tool_addition', tool: { type: 'tool_reference', name: block.toolName } }];
        if (block.type === 'tool-removal') return [{ type: 'tool_removal', tool: { type: 'tool_reference', name: block.toolName } }];
        notes.push(`developer content "${block.type}" dropped`);
        return [];
      });
      if (content.length > 0) systemUpdates.push({ role: 'system', content });
      continue;
    }
    if (node.role === 'system') {
      const text = textOf(node.content);
      if (inHistory && messages.length > 0) {
        if (text.length === 0) {
          notes.push('empty in-history system update dropped');
          continue;
        }
        systemUpdates.push({ role: 'system', content: [{ type: 'text', text }] });
      } else {
        historySystem = text;
      }
      continue;
    }
    let content;
    if (node.role === 'assistant') content = assistantBlocks(node, notes);
    else if (node.role === 'tool') content = [{ type: 'tool_result', tool_use_id: node.toolCallId, content: inputBlocks(node.content, ctx), ...(node.isError === undefined ? {} : { is_error: node.isError }) }];
    else content = inputBlocks(node.content, ctx);
    if ((node.role === 'user' || node.role === 'assistant') && content.length === 0) continue;
    if (node.role === 'assistant') flushSystemUpdates();
    const wireRole = node.role === 'tool' ? 'user' : node.role;
    const previous = messages.at(-1);
    if (previous?.role === wireRole) previous.content.push(...content);
    else messages.push({ role: wireRole, content });
  }
  flushSystemUpdates();
  // The adapter throws on these; a replay artifact should still be produced, so report instead.
  let pending = new Set();
  for (const message of messages) {
    if (message.role === 'assistant') {
      const calls = message.content.filter((b) => b.type === 'tool_use');
      pending = new Set(calls.map((b) => b.id));
      if (pending.size !== calls.length) notes.push('duplicate tool_use id within one assistant message');
    } else if (message.role === 'user') {
      const results = message.content.filter((b) => b.type === 'tool_result');
      for (const result of results) if (!pending.delete(result.tool_use_id)) notes.push(`tool_result ${result.tool_use_id} has no matching tool_use`);
      if (pending.size > 0) notes.push('tool_use calls are not immediately followed by their results');
      message.content = [...results, ...message.content.filter((b) => b.type !== 'tool_result')];
    }
  }
  if (pending.size > 0) notes.push('history ends with unresolved tool_use');

  let effort = config?.reasoningEffort ?? (opts.defaultReasoningEffort ?? DEFAULT_EFFORT);
  if (opts.thinkingDisabled) effort = 'off';
  if (!EFFORTS.includes(effort)) {
    notes.push(`reasoning effort "${effort}" is not a Messages value; using "${DEFAULT_EFFORT}"`);
    effort = DEFAULT_EFFORT;
  }
  const system = [opts.system, historySystem].filter(Boolean).join('\n\n');
  const maxTokens = config?.maxTokens ?? opts.modelMaxTokens ?? opts.defaultMaxTokens ?? DEFAULT_MAX_TOKENS;
  const body = {
    model: config?.model ?? record.route?.model,
    stream: opts.stream !== false,
    messages,
    max_tokens: maxTokens,
    thinking: { type: effort === 'off' ? 'disabled' : 'enabled' },
    ...(effort === 'off' ? {} : { output_config: { effort } }),
    ...(system.length === 0 ? {} : { system }),
    ...(config?.temperature === undefined ? {} : { temperature: config.temperature }),
    ...(config?.stop === undefined ? {} : { stop_sequences: config.stop }),
    ...(tools?.length ? { tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters, ...(t.deferLoading === true ? { defer_loading: true } : {}) })) } : {}),
  };
  const betas = [];
  if (messages.some((m) => m.content.some((b) => b.type === 'tool_addition' || b.type === 'tool_removal'))) betas.push('mid-conversation-tool-changes-2026-07-01');
  return {
    api: 'anthropic-messages',
    url: opts.url ?? null,
    headers: {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...(betas.length ? { 'anthropic-beta': betas.join(',') } : {}),
      ...(opts.authHeader ?? (opts.accountRoute ? { 'x-dsh-auth-token': opts.tokenPlaceholder ?? '$DSH_TOKEN' } : { 'x-api-key': opts.keyPlaceholder ?? '$DEEPSEEK_API_KEY' })),
    },
    body,
    fidelity: {
      level: 'wire-ported',
      exact: notes.length === 0,
      provenance: 'ported from @deepseek-ai/dsh-llm-deepseek src/serialize.ts (0.2.2-rc.3)',
      notes,
      info: ['DSH additionally sends model-hidden `dsh_session_log` / `dsh_plugin_packages` fields and attribution headers, omitted here', ...info],
    },
  };
}
