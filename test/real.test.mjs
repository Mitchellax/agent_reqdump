// Opt-in regression against the real ~/.dsh/sessions corpus on this machine.
// Run with AGENT_REQDUMP_TEST_REAL=1. Nothing is written; only structural invariants are checked.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractRequests } from '../src/dsh/extract.mjs';
import { listSessionFiles, resolveDshHome } from '../src/dsh/locate.mjs';
import { loadLogFile } from '../src/dsh/log.mjs';

const enabled = process.env.AGENT_REQDUMP_TEST_REAL === '1';

test('real corpus: every log loads and projects without surface warnings', { skip: !enabled && 'set AGENT_REQDUMP_TEST_REAL=1', timeout: 120000 }, () => {
  const sessions = listSessionFiles(`${resolveDshHome()}/sessions`);
  assert.ok(sessions.length > 0, 'no sessions under the DSH home');
  let loaded = 0;
  const failures = [];
  for (const session of sessions) {
    try {
      const log = loadLogFile(session.file);
      if (log.header.version > 4) continue;
      const { records, warnings } = extractRequests(log);
      const surfaceWarnings = warnings.filter((w) => w.includes('sourceEventSeqs') || w.includes('fell back'));
      assert.deepEqual(surfaceWarnings, [], `${session.id}: ${surfaceWarnings.join('; ')}`);
      for (const record of records.filter((r) => r.kind === 'conversation')) {
        assert.ok(record.request.messages.length > 0);
        assert.ok(record.seq.dispatch > record.seq.stepStart);
        assert.ok(record.route.model, `${session.id} ${record.turn}.${record.step} has no model`);
      }
      loaded += 1;
    } catch (error) {
      failures.push(`${session.id}: ${error.message}`);
    }
  }
  assert.deepEqual(failures, []);
  assert.ok(loaded > 0);
});
