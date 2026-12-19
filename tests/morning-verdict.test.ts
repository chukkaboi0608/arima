import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LedgerStore } from '../src/ledger/store.js';
import { readMorningVerdict, renderMorningVerdict } from '../src/report/morning-verdict.js';

test('Morning Verdict uses stable ledger facts, holds unknown attempts and blocks stale candidate gates', t => {
  const root = mkdtempSync(join(tmpdir(), 'arima-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, 'mission.sqlite');
  const missionId = 'report-fixture';
  const store = new LedgerStore(ledger);
  try {
    store.createMission({ id: missionId, baselineSha: 'a'.repeat(40), configSha256: 'b'.repeat(64),
      deadlineUtc: '2099-01-01T00:00:00Z' });
    store.reserveInferenceAttempt(missionId, 'unknown-fixture', 50,
      { requestsPerMinute: 10, tokensPerMinute: 10000, requestsPerDay: 10 }, Date.now(), 2);
    store.settleInferenceAttempt(missionId, 'unknown-fixture', 'unknown');
    const checkpoint = { state: 'CREATED', checkpoint: null } as const;
    store.appendEvent(missionId, 0, 'm2.gate', JSON.stringify({ origin: 'live', headSha: 'c'.repeat(40),
      status: 'pass', remediation: 'pass' }), checkpoint);
    store.appendEvent(missionId, 1, 'm2.verdict', JSON.stringify({ headSha: 'd'.repeat(40),
      decision: 'verified', reason: 'all-checks-pass', simulated: false }), checkpoint);
  } finally { store.close(); }
  const projection = readMorningVerdict(ledger, missionId);
  assert.equal(projection.eventCutoff, 2);
  assert.equal(projection.verdict?.decision, 'blocked');
  assert.equal(projection.verdict?.reason, 'report-exact-gate-evidence-missing');
  assert.deepEqual(projection.inference, { counted: 2, reported: 0, unknownReserved: 2, actualCashInr: null });
  assert.deepEqual(renderMorningVerdict(projection), renderMorningVerdict(readMorningVerdict(ledger, missionId)));
  const unsafe = renderMorningVerdict({ ...projection, missionId: '</textarea><script>alert(1)</script>' });
  assert.doesNotMatch(unsafe.html, /<script>/u);
  assert.match(unsafe.html, /&lt;script&gt;/u);
  assert.match(unsafe.markdown, /&lt;script&gt;/u);
});
