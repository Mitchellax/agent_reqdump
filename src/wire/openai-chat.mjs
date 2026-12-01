// OpenAI Chat Completions wire serializer for DSH's pi-ai routes: a port of
// the common path through @deepseek-ai/dsh-llm-pi-ai src/context.ts and
// @earendil-works/pi-ai 1.3.0 dist/api/openai-completions.js (convertMessages,
// convertTools, buildParams, detectCompat). Provider-specific thinking formats
// other than the generic `reasoning_effort`, DeepSeek, and Zai are reported, not reproduced.

import { fileHandleText, offloadedImageText, requestImageHandleText } from './handles.mjs';

const OFF = 'off';

/** Port of pi-ai `detectCompat`: the switches that decide body shape for a route. */
export function detectCompat(provider, baseUrl = '') {
  const url = baseUrl.toLowerCase();
  const isZai = provider === 'zai' || provider === 'zai-coding-cn' || url.includes('api.z.ai') || url.includes('open.bigmodel.cn');
  const isTogether = provider === 'together' || url.includes('api.together.ai') || url.includes('api.together.xyz');
  const isMoonshot = provider === 'moonshotai' || provider === 'moonshotai-cn' || url.includes('api.moonshot.');
  const isOpenRouter = provider === 'openrouter' || url.includes('openrouter.ai');
  const isCloudflareWorkersAI = provider === 'cloudflare-workers-ai' || url.includes('api.cloudflare.com');
  const isCloudflareAiGateway = provider === 'cloudflare-ai-gateway' || url.includes('gateway.ai.cloudflare.com');
  const isNvidia = provider === 'nvidia' || url.includes('integrate.api.nvidia.com');
  const isAntLing = provider === 'ant-ling' || url.includes('api.ant-ling.com');
  const isCerebras = provider === 'cerebras' || url.includes('cerebras.ai');
  const isDeepSeek = provider === 'deepseek' || url.includes('deepseek.com');
  const isNonStandard = isNvidia || isCerebras || provider === 'xai' || url.includes('api.x.ai') || isTogether || url.includes('chutes.ai') || isDeepSeek || isZai || isMoonshot || provider === 'opencode' || url.includes('opencode.ai') || isCloudflareWorkersAI || isCloudflareAiGateway || isAntLing;
  const useMaxTokens = url.includes('chutes.ai') || isDeepSeek || isMoonshot || isCloudflareAiGateway || isTogether || isNvidia || isAntLing || isZai;
  const isGrok = provider === 'xai' || url.includes('api.x.ai');
  return {
    supportsStore: !isNonStandard,
    supportsDeveloperRole: isOpenRouter ? false : !isNonStandard,
    supportsReasoningEffort: !isGrok && !isZai && !isMoonshot && !isTogether && !isCloudflareAiGateway && !isNvidia && !isAntLing,
    maxTokensField: useMaxTokens ? 'max_tokens' : 'max_completion_tokens',
    requiresToolResultName: false,
    requiresAssistantAfterToolResult: false,
    requiresThinkingAsText: false,
    requiresReasoningContentOnAssistantMessages: isDeepSeek,
    thinkingFormat: isDeepSeek ? 'deepseek' : isZai ? 'zai' : isTogether ? 'together' : isAntLing ? 'ant-ling' : isOpenRouter ? 'openrouter' : 'openai',
    supportsStrictMode: false,
    supportsMidConvoSystemMessages: false,
    supportsMidConvoToolAdditions: false,
    vllmPriority: undefined,
  };
}

function textOf(blocks) {
  return (blocks ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

function replayBlocks(node) {
  const state = node.replayState;
  return Array.isArray(state?.blocks) ? state.blocks : [];
}

function reasoningSignature(node) {
  const replay = replayBlocks(node);
  const index = (node.content ?? []).findIndex((b) => b.type === 'reasoning');
  return index < 0 ? undefined : replay[index]?.thinkingSignature;
}

function reminder(text) {
  return `<system-reminder>\n${text.replaceAll('</system-reminder>', '<\\/system-reminder>')}\n</system-reminder>`;
}

/**
 * Build the Chat Completions body for one logical request.
 * @param {object} record - conversation record from the DSH extractor.
 * @param {object} opts
 *   - `provider`, `baseUrl`: route identity driving compatibility detection.
 *   - `compat`: profile `compat` overrides (same keys as pi-ai).
 *   - `modelReasoning`: whether the route model declares reasoning (profile `reasoningEfforts`).
 *   - `thinkingLevelMap`: profile effort spelling map.
 *   - `defaultMaxTokens`: route `defaultMaxTokens` when the request omits one.
 *   - `modelMaxTokens`: model-catalog cap when the request omits one.
 *   - `defaultReasoningEffort`: route `reasoning` default when the request omits one.
 *   - `instructionRole`: force `system` or `developer` for the prompt (default from reasoning capability).
 *   - `attachments`: `{ image(ref) -> { mediaType, data } | null }` from an imported archive.
 *   - `stream`: keep SSE streaming (default true).
 */
export function toOpenAiChat(record, opts = {}) {
  const notes = [];
  const info = [];
  const compat = { ...detectCompat(opts.provider ?? record.route?.provider ?? '', opts.baseUrl ?? ''), ...(opts.compat ?? {}) };
  const { config, tools } = record.request;
  const modelReasoning = opts.modelReasoning === true;
  const levelMap = opts.thinkingLevelMap ?? {};
  const nodes = record.request.messages;

  // dsh-llm-pi-ai context.ts: leading system messages become pi-ai's `systemPrompt`
  // (v0–v2 logs keep the prompt in request/header instead of a system/message).
  let end = 0;
  const promptParts = record.request.headerSystem ? [record.request.headerSystem] : [];
  for (const node of nodes) {
    if (node.role !== 'system') break;
    promptParts.push(textOf(node.content));
    end += 1;
  }
  const systemPrompt = promptParts.filter(Boolean).join('\n\n');
  const instructionRole = opts.instructionRole ?? (modelReasoning && compat.supportsDeveloperRole ? 'developer' : 'system');
  if (instructionRole === 'developer') info.push('system prompt sent as a developer-role message (pi-ai uses it for reasoning models on OpenAI-style routes); override with --system-role system');

  const messages = [];
  const push = (message) => messages.push(message);
  let omittedReasoning = 0;
  let embeddedImages = 0;
  let missingImages = 0;
  const attachments = opts.attachments ?? null;
  // dsh-llm-pi-ai context.ts userContent: text stays text; every retained image is preceded by
  // its handle text and carried as base64 when the imported attachment bytes are available.
  const userParts = (blocks) => {
    const parts = [];
    for (const block of blocks ?? []) {
      if (block.type === 'text') {
        if (block.text.length > 0) parts.push({ type: 'text', text: block.text });
        continue;
      }
      if (block.type === 'image') {
        const ref = block.attachment ?? {};
        if (block.offloaded === true) {
          parts.push({ type: 'text', text: offloadedImageText(ref) });
          continue;
        }
        parts.push({ type: 'text', text: requestImageHandleText(ref, { width: ref.width, height: ref.height }) });
        const image = attachments?.image(ref);
        if (image) {
          parts.push({ type: 'image', data: Buffer.from(image.data).toString('base64'), mimeType: image.mediaType });
          embeddedImages += 1;
        } else {
          missingImages += 1;
        }
        continue;
      }
      if (block.type === 'file') parts.push({ type: 'text', text: fileHandleText(block.attachment ?? {}) });
    }
    return parts;
  };
  // pi-ai convertMessages: a plain string when every part is text, else text/image_url parts.
  const wireContent = (parts) => (parts.every((p) => p.type === 'text') ? parts.map((p) => p.text).join('') : parts.map((p) => (p.type === 'text' ? { type: 'text', text: p.text } : { type: 'image_url', image_url: { url: `data:${p.mimeType};base64,${p.data}` } })));
  const imageParts = (parts) => parts.filter((p) => p.type === 'image').map((p) => ({ type: 'image_url', image_url: { url: `data:${p.mimeType};base64,${p.data}` } }));
  const history = nodes.slice(end);
  for (let i = 0; i < history.length; i += 1) {
    const node = history[i];
    if (compat.requiresAssistantAfterToolResult && messages.at(-1)?.role === 'tool' && node.role === 'user') {
      push({ role: 'assistant', content: 'I have processed the tool results.' });
    }
    if (node.role === 'system' || node.role === 'developer') {
      const text = textOf(node.content);
      const toolChanges = (node.content ?? []).some((b) => b.type === 'tool-addition' || b.type === 'tool-removal');
      if (toolChanges) info.push('tool-addition/removal blocks are not sent on this route; the active tool list is sent at the start of every request instead (matches pi-ai without mid-conversation updates)');
      if (text.length === 0) continue;
      if (compat.supportsMidConvoSystemMessages) push({ role: instructionRole, content: text });
      else push({ role: 'user', content: reminder(text) });
      continue;
    }
    if (node.role === 'user') {
      const parts = userParts(node.content);
      push({ role: 'user', content: wireContent(parts) });
      continue;
    }
    if (node.role === 'assistant') {
      const text = (node.content ?? []).filter((b) => b.type === 'text' && b.text.trim().length > 0).map((b) => b.text).join('');
      const message = { role: 'assistant', content: compat.requiresAssistantAfterToolResult ? '' : null };
      if (text.length > 0) message.content = text;
      const thinking = (node.content ?? []).filter((b) => b.type === 'reasoning' && b.text.trim().length > 0);
      const signature = reasoningSignature(node);
      if (thinking.length > 0 && ['reasoning', 'reasoning_content', 'reasoning_text'].includes(signature)) {
        message[signature] = thinking.map((b) => b.text).join('\n');
      } else if (thinking.length > 0) {
        omittedReasoning += 1;
      }
      const calls = (node.content ?? []).filter((b) => b.type === 'tool-call');
      if (calls.length > 0) {
        message.tool_calls = calls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments } }));
      }
      if (compat.requiresReasoningContentOnAssistantMessages && modelReasoning && message.reasoning_content === undefined) message.reasoning_content = '';
      const hasContent = typeof message.content === 'string' ? message.content.length > 0 : (message.content?.length ?? 0) > 0;
      if (!hasContent && !message.tool_calls) continue;
      push(message);
      continue;
    }
    if (node.role === 'tool') {
      // pi-ai groups consecutive tool results; their images follow in one user message.
      let j = i;
      const images = [];
      for (; j < history.length && history[j].role === 'tool'; j += 1) {
        const result = history[j];
        const parts = userParts(result.content);
        const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
        const hasImages = parts.some((p) => p.type === 'image');
        const message = { role: 'tool', content: text.length > 0 ? text : hasImages ? '(see attached image)' : '(no output)', tool_call_id: result.toolCallId };
        if (compat.requiresToolResultName && result.toolName) message.name = result.toolName;
        push(message);
        images.push(...imageParts(parts));
      }
      i = j - 1;
      if (images.length > 0) {
        push({ role: 'user', content: [{ type: 'text', text: 'Attached image(s) from tool result:' }, ...images] });
      }
    }
  }
  if (missingImages) notes.push(`${missingImages} image occurrence(s) sent as handle text only; their bytes are not in the log (import the /export ZIP to embed them)`);
  if (embeddedImages) info.push(`${embeddedImages} image occurrence(s) embedded from imported attachments as base64 data URLs; request-preview dimensions are the attachment source dimensions`);

  const activeTools = (tools ?? []).filter((t) => t.deferLoading !== true);
  const hasToolHistory = nodes.some((n) => n.role === 'tool' || (n.role === 'assistant' && n.content.some((b) => b.type === 'tool-call')));
  const body = {
    model: config?.model ?? record.route?.model,
    messages: systemPrompt ? [{ role: instructionRole, content: systemPrompt }, ...messages] : messages,
    stream: opts.stream !== false,
  };
  if (compat.supportsUsageInStreaming !== false) body.stream_options = { include_usage: true };
  if (compat.supportsStore) body.store = false;
  // The pi-ai adapter forwards maxTokens only when the request carries one; a catalog
  // cap sizes the model and never reaches the wire unless prepareCall materialized it.
  const maxTokens = config?.maxTokens ?? (record.request.adapterDefaults?.maxTokens === true ? (opts.modelMaxTokens ?? opts.defaultMaxTokens) : null);
  if (maxTokens) body[compat.maxTokensField] = maxTokens;
  if (config?.temperature !== undefined) body.temperature = config.temperature;
  if (activeTools.length > 0) {
    body.tools = activeTools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters ?? { type: 'object', properties: {} }, ...(compat.supportsStrictMode === false ? {} : { strict: false }) } }));
  } else if (hasToolHistory) {
    body.tools = [];
  }
  if (compat.vllmPriority !== undefined) body.priority = compat.vllmPriority;

  const effort = config?.reasoningEffort ?? opts.defaultReasoningEffort;
  const mapped = effort ? (levelMap[effort] ?? effort) : undefined;
  if (compat.thinkingFormat === 'zai' && modelReasoning) {
    body.thinking = effort ? { type: 'enabled', clear_thinking: false } : { type: 'disabled' };
    if (effort && compat.supportsReasoningEffort && typeof mapped === 'string') body.reasoning_effort = mapped;
  } else if (compat.thinkingFormat === 'deepseek' && modelReasoning) {
    if (effort) body.thinking = { type: 'enabled' };
    else if (levelMap[OFF] !== null) body.thinking = { type: 'disabled' };
    if (effort && compat.supportsReasoningEffort) body.reasoning_effort = mapped ?? effort;
  } else if (compat.thinkingFormat === 'together' && modelReasoning) {
    body.reasoning = { enabled: !!effort };
    if (effort && compat.supportsReasoningEffort) body.reasoning_effort = mapped ?? effort;
  } else if (compat.thinkingFormat === 'openrouter' && modelReasoning) {
    body.reasoning = { effort: effort ? (mapped ?? effort) : (levelMap[OFF] ?? 'none') };
  } else if (['ant-ling', 'qwen', 'qwen-chat-template', 'chat-template', 'baseten', 'string-thinking'].includes(compat.thinkingFormat)) {
    notes.push(`thinking format "${compat.thinkingFormat}" is not reproduced; reasoning parameters omitted`);
  } else if (effort && modelReasoning && compat.supportsReasoningEffort) {
    body.reasoning_effort = mapped ?? effort;
  } else if (!effort && modelReasoning && compat.supportsReasoningEffort && typeof levelMap[OFF] === 'string') {
    body.reasoning_effort = levelMap[OFF];
  }
  if (!modelReasoning && config?.reasoningEffort) notes.push('route model does not declare reasoning; reasoningEffort is not sent on this wire');
  if (compat.supportsStrictMode !== false) notes.push('strict tool mode reproduced from route compat; verify against the catalog model');
  if (omittedReasoning) info.push(`${omittedReasoning} assistant message(s) with reasoning sent without reasoning_content: their replay state carries no signature (matches pi-ai)`);
  if (config?.maxTokens === undefined && record.request.adapterDefaults?.maxTokens !== true) info.push('no max_tokens field: the request carried no output cap (matches the pi-ai adapter)');

  return {
    api: 'openai-chat',
    url: opts.url ?? null,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${opts.keyPlaceholder ?? '$API_KEY'}`,
    },
    body,
    fidelity: {
      level: 'wire-ported',
      exact: notes.length === 0,
      provenance: 'ported from @deepseek-ai/dsh-llm-pi-ai src/context.ts and @earendil-works/pi-ai 1.3.0 dist/api/openai-completions.js (DSH 0.2.2-rc.3)',
      notes,
      info,
    },
  };
}
