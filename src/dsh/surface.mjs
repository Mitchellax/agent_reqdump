// Model-visible surface projection over DSH session events (port of the
// append/replace fold in @deepseek-ai/dsh-session) plus normalization of the
// v0–v3 flat tool-result form into the v4 tool-role message.

export const SURFACE_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result']);

/** Ordered surface nodes; `apply` folds one event, `snapshot` copies the current order. */
export class SurfaceProjector {
  constructor() {
    this.nodes = [];
    this.replacements = 0;
    this.warnings = [];
  }

  // `replace` endpoints name current surface nodes; everything positioned between
  // them goes, including nodes that earlier replacements put there under a later seq.
  apply(event) {
    if (!SURFACE_TYPES.has(event.type)) return;
    const op = event.surfaceOp ?? 'append';
    if (op === 'append') {
      this.nodes.push(event);
      return;
    }
    if (op && typeof op === 'object' && op.op === 'replace') {
      // v0 wrote `{ start, end }`; v3+ write `{ startSeq, endSeq }`.
      const startSeq = op.startSeq ?? op.start;
      const endSeq = op.endSeq ?? op.end;
      const startIndex = this.nodes.findIndex((n) => n.seq === startSeq);
      const endIndex = this.nodes.findIndex((n) => n.seq === endSeq);
      let removed;
      if (startIndex >= 0 && endIndex >= startIndex) {
        removed = this.nodes.splice(startIndex, endIndex - startIndex + 1);
        this.nodes.splice(startIndex, 0, event);
      } else {
        const firstIndex = this.nodes.findIndex((n) => n.seq >= startSeq && n.seq <= endSeq);
        removed = this.nodes.filter((n) => n.seq >= startSeq && n.seq <= endSeq);
        this.nodes = this.nodes.filter((n) => n.seq < startSeq || n.seq > endSeq);
        this.nodes.splice(firstIndex < 0 ? this.nodes.length : firstIndex, 0, event);
        this.warnings.push(`${event.type}#${event.seq}: replace endpoints ${startSeq}..${endSeq} are not both on the surface; fell back to seq range`);
      }
      const cited = new Set(event.sourceEventSeqs ?? []);
      const uncited = removed.filter((n) => !cited.has(n.seq));
      if (uncited.length) this.warnings.push(`${event.type}#${event.seq}: ${uncited.length} replaced node(s) are not cited in sourceEventSeqs`);
      this.replacements += 1;
      return;
    }
    throw new Error(`unsupported surfaceOp ${JSON.stringify(op)} on ${event.type}#${event.seq}`);
  }

  snapshot() {
    return this.nodes.slice();
  }
}

function toolResultOf(event) {
  const { data } = event;
  const m = data.message ?? {};
  const base = { seq: event.seq, time: event.time, id: m.id, source: m.source, error: data.error, meta: data.meta };
  if (m.role === 'tool') {
    return { ...base, role: 'tool', toolCallId: m.toolCallId ?? m.source?.callId, content: m.content ?? [], isError: m.isError === true };
  }
  // v0–v3: user-role message whose content holds `tool-result` blocks.
  const content = [];
  let toolCallId = m.source?.callId;
  let isError = false;
  for (const block of m.content ?? []) {
    if (block.type !== 'tool-result') continue;
    toolCallId = block.toolCallId ?? toolCallId;
    isError = isError || block.isError === true;
    if (Array.isArray(block.content)) content.push(...block.content);
    else if (typeof block.text === 'string') content.push({ type: 'text', text: block.text });
  }
  return { ...base, role: 'tool', toolCallId, content, isError };
}

/** One surface event as a provider-neutral message, independent of the log's format version. */
export function normalizeSurfaceNode(event) {
  const d = event.data ?? {};
  // `user/message` data is the message itself; the other surface events wrap it in `data.message`.
  const m = event.type === 'user/message' ? d : d.message ?? {};
  const base = { seq: event.seq, time: event.time, id: m.id, source: m.source };
  switch (event.type) {
    case 'system/message':
      return { ...base, role: 'system', content: m.content ?? [] };
    case 'developer/message':
      return { ...base, role: 'developer', content: m.content ?? [], turn: d.turn, step: d.step, headerSeq: d.headerSeq };
    case 'user/message':
      return { ...base, role: 'user', content: m.content ?? [], ...(d.turn === undefined ? {} : { turn: d.turn, step: d.step }) };
    case 'assistant/message':
      return {
        ...base,
        role: 'assistant',
        content: m.content ?? [],
        provider: m.source?.provider,
        model: m.source?.model,
        replayState: m.source?.replayState,
        usage: d.usage,
        interrupted: d.interrupted === true,
      };
    case 'tool/result':
      return toolResultOf(event);
    default:
      throw new Error(`not a surface event: ${event.type}`);
  }
}

/** Terminal outcome of one embedded assistant stream (`finish`/`error`/`aborted` chunk). */
export function streamOutcome(stream) {
  let usage;
  let firstChunkTime;
  for (const record of stream ?? []) {
    if (firstChunkTime === undefined) firstChunkTime = record.time0 ?? record.time;
    if (record.type !== 'chunk') continue;
    const chunk = record.chunk ?? {};
    if (chunk.type === 'usage') usage = chunk.usage;
    if (chunk.type === 'finish') {
      const reason = chunk.reason ?? {};
      return {
        finish: reason.kind ?? chunk.finishReason ?? null,
        failure: reason.failure ?? null,
        usage: usage ?? chunk.usage,
        replayState: chunk.replayState ?? null,
        firstChunkTime,
        settledAt: record.time,
      };
    }
  }
  return { finish: null, failure: null, usage, replayState: null, firstChunkTime, settledAt: undefined };
}
