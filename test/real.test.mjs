// Opt-in regression against the real ~/.dsh/sessions corpus on this machine.
// Run with AGENT_REQDUMP_TEST_REAL=1. Nothing is written; only structural invariants are checked.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordForStep, scanSession } from '../src/dsh/extract.mjs';
import { listSessionFiles, resolveDshHome } from '../src/dsh/locate.mjs';
import { loadLogFile } from '../src/dsh/log.mjs';

const enabled = process.env.AGENT_REQDUMP_TEST_REAL === '1';

// Normalization may reshape wrappers (v3 tool-result blocks, user/message data), so the
// invariant is text conservation: every `text` string recorded on the event, in order,
// is exactly what the materialized node carries. Reports lengths only, never content.
function allText(value, out = []) {
  if (Array.isArray(value)) for (const item of value) allText(item, out);
  else if (value && typeof value === 'object') {
    if (typeof value.text === 'string') out.push(value.text);
    for (const key of Object.keys(value)) if (key !== 'text' && key !== 'stream' && key !== 'replayState') allText(value[key], out);
  }
  return out;
}

function assertNodesMatchEvents(log, step) {
  const record = recordForStep(log, step);
  for (const node of record.request.messages) {
    const event = step.dispatched.snapshot.find((e) => e.seq === node.seq);
    const recorded = allText(event.type === 'user/message' ? event.data.content : event.data.message?.content);
    const materialized = allText(node.content);
    assert.equal(materialized.length, recorded.length, `${log.header.id} ${event.type}#${node.seq}: ${recorded.length} text block(s) recorded, ${materialized.length} materialized`);
    assert.ok(materialized.every((t, i) => t === recorded[i]), `${log.header.id} ${event.type}#${node.seq}: text drifted (recorded ${recorded.reduce((n, t) => n + t.length, 0)} chars, materialized ${materialized.reduce((n, t) => n + t.length, 0)} chars)`);
  }
  return record;
}

test('real corpus: every log loads, projects without surface warnings, and keeps recorded content', { skip: !enabled && 'set AGENT_REQDUMP_TEST_REAL=1', timeout: 300000 }, () => {
  const sessions = listSessionFiles(`${resolveDshHome()}/sessions`);
  assert.ok(sessions.length > 0, 'no sessions under the DSH home');
  let loaded = 0;
  const failures = [];
  for (const session of sessions) {
    try {
      const log = loadLogFile(session.file);
      if (log.header.version > 4) continue;
      const { steps, warnings } = scanSession(log);
      const surfaceWarnings = warnings.filter((w) => w.includes('sourceEventSeqs') || w.includes('fell back'));
      assert.deepEqual(surfaceWarnings, [], `${session.id}: ${surfaceWarnings.join('; ')}`);
      const dispatched = steps.filter((s) => s.dispatched);
      // Materialize a sample: first, middle, last — the full set would be O(steps × surface).
      for (const step of [dispatched[0], dispatched[Math.floor(dispatched.length / 2)], dispatched.at(-1)].filter(Boolean)) {
        const record = assertNodesMatchEvents(log, step);
        assert.ok(record.request.messages.length > 0);
        assert.ok(record.seq.dispatch > record.seq.stepStart);
        assert.ok(record.route.model, `${session.id} ${record.turn}.${record.step} has no model`);
        assert.ok(record.request.messages.filter((m) => m.role === 'user' && m.source?.kind === 'user').length > 0 || dispatched[0] !== step, `${session.id} ${record.turn}.${record.step} lost its human prompt`);
      }
      loaded += 1;
    } catch (error) {
      failures.push(`${session.id}: ${error.message}`);
    }
  }
  assert.deepEqual(failures, []);
  assert.ok(loaded > 0);
});
