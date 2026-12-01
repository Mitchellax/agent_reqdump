// Rebuild every model request a DSH session log stands for.
//
// DSH logs the provider-neutral request, never the HTTP body: `request/header`
// carries call config, adapter defaults, and tool schemas; the surface events
// (`system|developer|user|assistant` messages and tool results) are folded in
// order with their `append`/`replace` operations. One agent step is one model
// call (retries reuse the same input), so a step's input is the surface state
// at its first assistant event. That is the "Model-visible ⟺ logged" contract
// of @deepseek-ai/dsh-session, reproduced here without loading DSH itself.

import { normalizeSurfaceNode, streamOutcome, SurfaceProjector } from './surface.mjs';

const AUX_TITLE = 'session/title-llm-request';
const AUX_COMPACTION = 'compaction/summary';
const AUX_WEB_SEARCH = 'web/deepseek-search-llm-request';
const INHERITED_CUT = 'session/end-seed';

function textOf(blocks) {
  return (blocks ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

function blockTypes(messages) {
  const counts = {};
  for (const m of messages) for (const b of m.content ?? []) counts[b.type] = (counts[b.type] ?? 0) + 1;
  return counts;
}

// Rough size without serializing: string fields only, so no MB-sized temporary strings.
function approxChars(messages, tools) {
  let total = 0;
  const walk = (value) => {
    if (typeof value === 'string') total += value.length;
    else if (Array.isArray(value)) for (const item of value) walk(item);
    else if (value && typeof value === 'object') for (const key of Object.keys(value)) walk(value[key]);
  };
  for (const m of messages) walk(m.content ?? []);
  walk(tools);
  return total;
}

function routeOf(config, context, responseSource) {
  return {
    provider: config?.provider ?? context?.provider ?? responseSource?.provider ?? null,
    model: config?.model ?? context?.model ?? responseSource?.model ?? null,
    contextWindow: context?.contextWindow ?? null,
    systemPromptUpdate: context?.systemPromptUpdate ?? null,
    headerSeq: null,
    contextSeq: null,
  };
}

function buildConversationRecord(log, step) {
  const { dispatched, turn, step: stepNo } = step;
  const nodes = dispatched.snapshot.map(normalizeSurfaceNode);
  const headerEvent = dispatched.header;
  const contextEvent = dispatched.context;
  const epoch = headerEvent?.data?.header ?? {};
  const config = epoch.config ?? {};
  const responseMessage = step.message?.event?.data?.message;
  const route = routeOf(config, contextEvent?.data, responseMessage?.source);
  route.headerSeq = headerEvent?.seq ?? null;
  route.contextSeq = contextEvent?.seq ?? null;

  const leadingSystem = [];
  for (const node of nodes) {
    if (node.role !== 'system') break;
    leadingSystem.push(node);
  }
  // v0–v2 logs carried the rendered prompt inside request/header (`header.system`, since retired).
  const headerSystem = typeof epoch.system === 'string' && epoch.system.length > 0 ? epoch.system : null;
  const inputSeqs = dispatched.snapshot.map((e) => e.seq);
  const notes = ['logical request rebuilt from the session log: request/header snapshot + surface projection at dispatch'];
  if (headerSystem) notes.push('system prompt taken from request/header.header.system (v0–v2 layout; no system/message event)');
  const types = blockTypes(nodes);
  if (types.image) notes.push(`${types.image} image block(s) are durable references; their wire bytes (Files id or base64) are resolved at request time and are not in the log`);
  if (types.file) notes.push(`${types.file} file block(s) are projected by DSH to deterministic handle text at request time; the projection is not reproduced here`);
  if (!headerEvent) notes.push('no request/header before dispatch: call config and tools are unknown for this step');
  const replay = step.message?.outcome?.replayState ?? responseMessage?.source?.replayState ?? null;
  if (replay?.response?.api) notes.push(`response replay state reports wire api "${replay.response.api}"`);
  if (step.attempts.length) notes.push(`${step.attempts.length} failed/cancelled attempt(s) preceded the settled response; every attempt re-sent this same input`);

  const outcome = step.message?.outcome ?? null;
  const response = step.message
    ? {
        seq: step.message.seq,
        time: step.message.time,
        finish: outcome?.finish ?? null,
        failure: outcome?.failure ?? null,
        usage: outcome?.usage ?? step.message.event?.data?.usage ?? null,
        interrupted: step.message.event?.data?.interrupted === true,
        content: responseMessage?.content ?? [],
        provider: responseMessage?.source?.provider ?? null,
        model: responseMessage?.source?.model ?? null,
        replayState: replay,
        attempts: step.attempts.map((a) => ({ seq: a.seq, time: a.time, finish: a.outcome?.finish ?? null, failure: a.outcome?.failure ?? null })),
      }
    : {
        seq: null,
        finish: null,
        failure: step.attempts.at(-1)?.outcome?.failure ?? null,
        usage: step.attempts.at(-1)?.outcome?.usage ?? null,
        content: [],
        attempts: step.attempts.map((a) => ({ seq: a.seq, time: a.time, finish: a.outcome?.finish ?? null, failure: a.outcome?.failure ?? null })),
      };

  const lastInput = dispatched.snapshot.at(-1);
  const requestTime = Math.max(lastInput?.time ?? 0, headerEvent?.time ?? 0, contextEvent?.time ?? 0);

  return {
    cirVersion: 1,
    harness: 'dsh',
    kind: 'conversation',
    session: {
      id: log.header?.id ?? null,
      cwd: log.header?.cwd ?? null,
      formatVersion: log.header?.version ?? null,
      agentPreset: log.header?.agentPreset ?? null,
      parentSession: log.header?.parentSession ?? null,
      isSeeded: log.header?.isSeeded ?? false,
    },
    turn,
    step: stepNo,
    seq: { stepStart: step.stepStart, dispatch: dispatched.seq, inputFrom: inputSeqs[0] ?? null, inputTo: inputSeqs.at(-1) ?? null, stepEnd: step.stepEnd },
    time: { stepStart: step.stepStartTime, request: requestTime || null, firstChunk: outcome?.firstChunkTime ?? step.attempts[0]?.outcome?.firstChunkTime ?? null, settled: outcome?.settledAt ?? step.message?.time ?? null },
    route,
    request: {
      config,
      adapterDefaults: epoch.adapterDefaults ?? null,
      tools: epoch.tools ?? [],
      header: headerEvent ? { seq: headerEvent.seq, reason: headerEvent.data.reason, startsSeries: headerEvent.data.startsSeries === true } : null,
      context: contextEvent ? { ...contextEvent.data, seq: contextEvent.seq } : null,
      headerSystem,
      systemPrefix: leadingSystem.map((n) => textOf(n.content)).filter(Boolean).join('\n\n') || headerSystem || '',
      messages: nodes,
      stats: {
        messageCount: nodes.length,
        roleCounts: nodes.reduce((acc, n) => ({ ...acc, [n.role]: (acc[n.role] ?? 0) + 1 }), {}),
        toolCount: (epoch.tools ?? []).length,
        approxChars: approxChars(nodes, epoch.tools ?? []),
      },
    },
    response,
    fidelity: { level: 'logical', exact: true, notes },
  };
}

function buildAuxRecord(log, event) {
  const d = event.data ?? {};
  const base = { cirVersion: 1, harness: 'dsh', kind: 'auxiliary', session: { id: log.header?.id ?? null, cwd: log.header?.cwd ?? null, formatVersion: log.header?.version ?? null }, seq: { event: event.seq }, time: { request: event.time } };
  if (event.type === AUX_TITLE) {
    return { ...base, aux: 'title', route: { provider: d.route?.provider ?? null, model: d.route?.model ?? null }, request: { system: d.system ?? null, messages: d.messages ?? [], maxTokens: d.maxTokens ?? null, messageSeqs: d.messageSeqs ?? [] }, fidelity: { level: 'logical', exact: true, notes: ['title-generation request is logged in full'] } };
  }
  if (event.type === AUX_COMPACTION) {
    return {
      ...base,
      aux: 'compaction',
      route: { provider: d.provider ?? null, model: d.model ?? null },
      request: { maxTokens: d.maxTokens ?? null, shadowedRange: d.shadowedRange ?? null, shadowedSeqs: d.shadowedSeqs ?? [], shadowedTokenCount: d.shadowedTokenCount ?? null },
      response: { usage: d.usage ?? null, summary: d.summary ?? [] },
      fidelity: { level: 'metadata', exact: false, notes: ['compaction summarizer prompt is not logged; only route, limits, and usage are'] },
    };
  }
  if (event.type === AUX_WEB_SEARCH) {
    return { ...base, aux: 'web-search', captured: { endpoint: d.endpoint ?? null, apiVersion: d.apiVersion ?? null, body: d.body ?? null }, fidelity: { level: 'captured', exact: true, notes: ['request body is logged verbatim by the web-search plugin'] } };
  }
  return null;
}

/**
 * Scan a log once and return step descriptors without materializing any request.
 * Cost is O(events + steps × surface size) reference copies; the heavy per-step work
 * (message normalization, stats, wire) happens only in `recordForStep` for the steps
 * a caller actually selects.
 * @param {object} log - `{ header, events }` from `loadLogFile`/`loadLogBuffer`/`loadLogZip`.
 * @returns {{ steps: object[], aux: object[], warnings: string[] }}
 */
export function scanSession(log) {
  const steps = [];
  const aux = [];
  const warnings = [];
  const projector = new SurfaceProjector();
  let header = null;
  let context = null;
  let turn = 0;
  let open = null;
  let inheritedCut = null;

  const close = (endEvent) => {
    if (!open) return;
    open.stepEnd = endEvent?.seq ?? null;
    open.stepEndTime = endEvent?.time ?? null;
    open.openAtLogEnd = !endEvent;
    steps.push(open);
    if (!open.dispatched) warnings.push(`turn ${open.turn} step ${open.step}: no assistant event; the request was never dispatched or never settled`);
  };

  for (const event of log.events) {
    switch (event.type) {
      case 'turn/start':
        turn = event.data?.turn ?? turn;
        break;
      case 'step/start':
        if (open) close(event);
        open = { kind: 'conversation', turn, step: event.data?.step ?? null, stepStart: event.seq, stepStartTime: event.time, dispatched: null, attempts: [], message: null };
        break;
      case 'step/end':
        close(event);
        open = null;
        break;
      case 'turn/end':
        close(event);
        open = null;
        break;
      case 'request/header':
        header = event;
        break;
      case 'request/context':
        context = event;
        break;
      case INHERITED_CUT:
        if (event.data?.inherited === true) inheritedCut = event.seq;
        break;
      case 'assistant/message':
      case 'assistant/attempt': {
        if (!open) {
          warnings.push(`${event.type}#${event.seq} outside any step`);
          break;
        }
        if (!open.dispatched) {
          open.dispatched = { seq: event.seq, snapshot: projector.snapshot(), header, context };
        }
        const outcome = streamOutcome(event.data?.stream);
        if (event.type === 'assistant/message') open.message = { seq: event.seq, time: event.time, outcome, event };
        else open.attempts.push({ seq: event.seq, time: event.time, outcome });
        break;
      }
      case AUX_TITLE:
      case AUX_COMPACTION:
      case AUX_WEB_SEARCH: {
        const record = buildAuxRecord(log, event);
        if (record) aux.push(record);
        break;
      }
      default:
    }
    projector.apply(event);
  }
  if (open) close(null);
  if (inheritedCut !== null) warnings.push(`session is a fork; events before seq ${inheritedCut} are inherited from the parent`);
  warnings.push(...projector.warnings);
  return { steps, aux, warnings };
}

/** The CIR record for one dispatched step descriptor from `scanSession`; null when it never dispatched. */
export function recordForStep(log, step) {
  return step?.dispatched ? buildConversationRecord(log, step) : null;
}

/**
 * Extract every request of a log (scan + materialize all steps).
 * @param {object} log - `{ header, events }` from `loadLogFile`/`loadLogBuffer`/`loadLogZip`.
 * @returns {{ records: object[], steps: object[], warnings: string[] }}
 */
export function extractRequests(log) {
  const { steps, aux, warnings } = scanSession(log);
  const records = [...aux];
  for (const step of steps) {
    const record = recordForStep(log, step);
    if (record) records.push(record);
  }
  records.sort((a, b) => (a.seq.dispatch ?? a.seq.event ?? 0) - (b.seq.dispatch ?? b.seq.event ?? 0));
  return { records, steps, warnings };
}

/**
 * Cheap per-step summary straight from a descriptor: coordinates, route, sizes, outcome.
 * No message is normalized, so summarizing every step of a huge log stays fast.
 */
export function stepSummary(log, step) {
  const d = step.dispatched;
  const epoch = d?.header?.data?.header ?? {};
  const outcome = step.message?.outcome ?? step.attempts.at(-1)?.outcome ?? null;
  return {
    kind: 'conversation',
    session: { id: log.header?.id ?? null, cwd: log.header?.cwd ?? null, formatVersion: log.header?.version ?? null },
    turn: step.turn,
    step: step.step,
    seq: { stepStart: step.stepStart, dispatch: d?.seq ?? null, stepEnd: step.stepEnd },
    time: { stepStart: step.stepStartTime, request: Math.max(d?.snapshot.at(-1)?.time ?? 0, d?.header?.time ?? 0, d?.context?.time ?? 0) || null, firstChunk: outcome?.firstChunkTime ?? null, settled: outcome?.settledAt ?? step.stepEndTime ?? null },
    route: routeOf(epoch.config, d?.context?.data, step.message?.event?.data?.message?.source),
    dispatched: Boolean(d),
    messageCount: d?.snapshot.length ?? 0,
    toolCount: (epoch.tools ?? []).length,
    finish: outcome?.finish ?? null,
    failure: outcome?.failure ?? null,
    usage: outcome?.usage ?? step.message?.event?.data?.usage ?? null,
    attempts: step.attempts.length,
  };
}

/**
 * Filter step descriptors and/or records: by kind, and to the last `lastTurns` turns /
 * `lastSteps` steps / an explicit `turn.step`. Works on anything with `kind`/`turn`/`step`/`aux`.
 */
export function selectRecords(records, { kinds = ['conversation'], lastTurns, lastSteps, turn, step, aux } = {}) {
  let out = records.filter((r) => (kinds === 'all' ? true : kinds.includes(r.kind)));
  if (aux) out = out.filter((r) => r.kind !== 'auxiliary' || aux.includes(r.aux));
  const conversation = out.filter((r) => r.kind === 'conversation');
  const maxTurn = Math.max(0, ...conversation.map((r) => r.turn));
  if (turn !== undefined) out = out.filter((r) => r.kind !== 'conversation' || (r.turn === turn && (step === undefined || r.step === step)));
  else if (lastTurns) out = out.filter((r) => r.kind !== 'conversation' || r.turn > maxTurn - lastTurns);
  if (lastSteps) {
    const kept = new Set(conversation.slice(-lastSteps));
    out = out.filter((r) => r.kind !== 'conversation' || kept.has(r));
  }
  return out;
}
