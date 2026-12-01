// Choosing and running the wire serializer for one logical request, using the
// DSH profile for the route's protocol, endpoint, and defaults.

import { routeFor } from '../dsh/profile.mjs';
import { toAnthropicMessages } from './anthropic-messages.mjs';
import { toOpenAiChat } from './openai-chat.mjs';

const PATH_FOR = {
  'openai-completions': '/chat/completions',
  'anthropic-messages': '/v1/messages',
  'openai-responses': '/responses',
};

/** Join a base URL and a path the way DSH adapters do: an exact final `/v1` is reused for Messages. */
export function endpoint(baseUrl, protocol) {
  const base = String(baseUrl).replace(/\/+$/, '');
  const path = PATH_FOR[protocol];
  if (!path) return base;
  if (protocol === 'anthropic-messages' && /\/v1$/.test(base)) return `${base}/messages`;
  return `${base}${path}`;
}

const modelEntry = (route, model) => route.models.find((m) => m && m.id === model) ?? null;

/**
 * Build the wire request for a conversation record.
 * @returns {{ wire?: object, reason?: string }} `wire` is `{ api, url, headers, body, fidelity, adapter, protocol }`.
 */
export function buildWire(record, { profile, route, baseUrl, stream = true, protocol, keyPlaceholder, systemRole, attachments } = {}) {
  if (record.kind !== 'conversation') return { reason: 'only conversation requests have a wire form' };
  const provider = record.route?.provider;
  const r = route ?? (profile ? routeFor(profile, provider) : null);
  const replayApi = record.response?.replayState?.response?.api ?? null;
  const notes = [];
  let proto = protocol ?? replayApi ?? r?.api ?? (r?.adapter === 'pi-ai' ? 'openai-completions' : r?.adapter === 'deepseek' ? 'anthropic-messages' : null);
  if (proto === 'openai-chat') proto = 'openai-completions';
  const base = baseUrl ?? r?.baseUrl ?? null;
  const key = keyPlaceholder ?? (r?.apiKeyEnv ? `$${r.apiKeyEnv}` : undefined);

  if (r?.adapter === 'deepseek' || (proto === 'anthropic-messages' && r?.adapter !== 'pi-ai')) {
    const model = modelEntry(r ?? { models: [] }, record.route?.model);
    const wire = toAnthropicMessages(record, {
      url: base ? endpoint(base, 'anthropic-messages') : null,
      inHistory: record.route?.systemPromptUpdate === 'in-history' || model?.systemPromptUpdate === 'in-history',
      defaultMaxTokens: r?.defaultMaxTokens ?? null,
      modelMaxTokens: model?.maxTokens ?? null,
      defaultReasoningEffort: r?.defaultReasoningEffort ?? null,
      thinkingDisabled: r?.thinking === 'disabled',
      accountRoute: r?.account === true,
      keyPlaceholder: key,
      attachments,
      stream,
    });
    wire.adapter = 'deepseek';
    wire.protocol = 'anthropic-messages';
    if (!base) notes.push('base URL unknown: pass --base-url or run where the DSH profile is readable');
    if (!r) notes.push('provider route not found in the DSH profile; adapter defaults assumed');
    wire.fidelity.notes.push(...notes);
    return { wire };
  }

  if (proto && proto !== 'openai-completions') return { reason: `wire protocol "${proto}" is not implemented; use the logical request` };
  if (!r?.adapter && !proto) return { reason: 'unknown wire protocol: no DSH profile route and no replay state' };

  const model = modelEntry(r ?? { models: [] }, record.route?.model);
  const efforts = model?.reasoningEfforts ?? r?.reasoning ?? null;
  const levelMap = efforts && typeof efforts === 'object' && !Array.isArray(efforts) ? efforts : {};
  // A declared model entry inherits the catalog's reasoning capability unless it says `reasoningEfforts: false`;
  // an undeclared one only reasons when the route declares a `reasoning` level.
  const declaredReasoning = model ? model.reasoningEfforts !== false : null;
  const wire = toOpenAiChat(record, {
    provider,
    baseUrl: base ?? '',
    compat: r?.compat,
    url: base ? endpoint(base, 'openai-completions') : null,
    modelReasoning: declaredReasoning ?? (typeof r?.reasoning === 'string' || Object.keys(levelMap).length > 0),
    thinkingLevelMap: levelMap,
    defaultMaxTokens: r?.defaultMaxTokens ?? 128000,
    modelMaxTokens: model?.maxTokens ?? null,
    defaultReasoningEffort: typeof r?.reasoning === 'string' ? r.reasoning : null,
    keyPlaceholder: key,
    instructionRole: systemRole,
    attachments,
    stream,
  });
  wire.adapter = r?.adapter ?? 'pi-ai';
  wire.protocol = 'openai-completions';
  if (!base) notes.push('base URL unknown: pass --base-url or run where the DSH profile is readable');
  if (r?.unknown) notes.push(`provider "${provider}" is not in the DSH profile; protocol assumed openai-completions`);
  wire.fidelity.notes.push(...notes);
  return { wire };
}

export { toAnthropicMessages, toOpenAiChat };
