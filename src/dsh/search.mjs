// Locating a text fragment across a session log without printing any content:
// the attribution question is "was this text in the request, or only in the
// model's output?" — the answer separates local-context injection from a
// model-service cache/batching bleed.

const SKIP_KEYS = new Set(['stream', 'replayState']);

function collectTexts(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectTexts(item, out);
  else if (value && typeof value === 'object') for (const key of Object.keys(value)) if (!SKIP_KEYS.has(key)) collectTexts(value[key], out);
  return out;
}

const occurrences = (text, needle) => text.split(needle).length - 1;

const INPUT_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'tool/result']);
const OUTPUT_TYPES = new Set(['assistant/message', 'assistant/attempt', 'tool/call']);
const AUX_TYPES = new Set(['session/title-llm-request', 'compaction/summary', 'web/deepseek-search-llm-request']);

function surfaceMeta(event) {
  const d = event.data ?? {};
  const m = event.type === 'user/message' ? d : d.message ?? {};
  return {
    role: m.role ?? null,
    sourceKind: m.source?.kind ?? null,
    provider: m.source?.provider ?? null,
    model: m.source?.model ?? null,
    turn: d.turn ?? null,
    step: d.step ?? null,
  };
}

/**
 * Find every event whose (non-stream) text contains `query`.
 * @returns {{ matches: object[], inInput: object[], inOutput: object[], inAux: object[] }}
 *   Match rows carry coordinates and attribution only, never the matching text.
 */
export function searchLog(log, query, { caseSensitive = false, turn } = {}) {
  const needle = caseSensitive ? query : query.toLowerCase();
  const matches = [];
  for (const event of log.events) {
    if (turn !== undefined && (event.data?.turn ?? null) !== turn) continue;
    const texts = collectTexts(event.data);
    const hits = caseSensitive
      ? texts.reduce((n, t) => n + occurrences(t, query), 0)
      : texts.reduce((n, t) => n + occurrences(t.toLowerCase(), needle), 0);
    if (!hits) continue;
    matches.push({ seq: event.seq, time: event.time, type: event.type, hits, surface: event.surfaceOp !== undefined, ...surfaceMeta(event) });
  }
  return {
    matches,
    inInput: matches.filter((m) => INPUT_TYPES.has(m.type)),
    inOutput: matches.filter((m) => OUTPUT_TYPES.has(m.type)),
    inAux: matches.filter((m) => AUX_TYPES.has(m.type)),
  };
}

/** One-line verdict for a search result, safe to read aloud: coordinates only. */
export function verdict({ inInput, inOutput, inAux }) {
  const kinds = [...new Set(inInput.map((m) => m.sourceKind ?? 'unknown'))];
  if (inInput.length === 0 && inOutput.length === 0 && inAux.length === 0) return 'no match anywhere in this log';
  if (inInput.length === 0 && inOutput.length > 0) return `the request never contained this text; it appears only in model output (${inOutput.length} event(s)) — points at the model service (cache/batching bleed), not at local context`;
  const roleKinds = kinds.join(', ');
  if (kinds.every((k) => k === 'user')) return `the text entered through ${inInput.length} human/injected user message(s) (source: ${roleKinds}) — check what was actually typed or pasted`;
  return `the request contained it via ${inInput.length} event(s) injected by DSH subsystems (source kinds: ${roleKinds}) — a plugin or context injector on this machine put another session's content into the prompt`;
}
