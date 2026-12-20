import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LedgerStore } from '../src/ledger/store.js';
import { buildPresentation, deriveOutcome, OUTCOME_COPY, presentationDigest } from '../src/report/presentation.js';
import { readMorningVerdict } from '../src/report/morning-verdict.js';

function createFixtureLedger(root: string, missionId: string) {
  const ledger = join(root, `${missionId}.sqlite`);
  const store = new LedgerStore(ledger);
  store.createMission({ id: missionId, baselineSha: 'a'.repeat(40), configSha256: 'b'.repeat(64),
    deadlineUtc: '2099-01-01T00:00:00Z' });
  return { ledger, store };
}

// A verdict only counts with exact-head gate evidence (the report blocks it otherwise); `completed` finalizes the mission.
function fixture(t: import('node:test').TestContext, decision?: string, simulated = false, completed = true) {
  const root = mkdtempSync(join(tmpdir(), 'arima-presentation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missionId = 'presentation-test';
  const { ledger, store } = createFixtureLedger(root, missionId);
  if (decision) {
    store.appendEvent(missionId, 0, 'm2.gate', JSON.stringify({ origin: 'live', headSha: 'c'.repeat(40), status: 'pass',
      remediation: 'pass' }), { state: 'CREATED', checkpoint: null });
    store.appendEvent(missionId, 1, 'm2.verdict', JSON.stringify({ headSha: 'c'.repeat(40), decision,
      reason: 'fixture-reason', simulated }), { state: completed ? 'COMPLETED' : 'CREATED', checkpoint: null });
  }
  store.close();
  return readMorningVerdict(ledger, missionId);
}

const opts = { generatedAtUtc: '2025-01-01T00:00:00Z' };

test('builds outcomes and relevant metrics for live, simulated and rejected verdicts', t => {
  const live = buildPresentation(fixture(t, 'verified'), opts);
  assert.equal(live.outcome, 'verified-repair');
  assert.equal(live.headline, OUTCOME_COPY['verified-repair'].headline);
  assert.equal(live.subtitle, OUTCOME_COPY['verified-repair'].subtitle);
  assert.equal(live.executionMode, 'live');
  assert.deepEqual(live.metrics[5]?.value, { state: 'value', value: 1 });

  const simulated = buildPresentation(fixture(t, 'verified', true), opts);
  assert.notEqual(simulated.outcome, 'verified-repair');
  // Neither a simulated success nor a simulated rejection may be headlined as a mission result, nor as "no defects".
  assert.equal(simulated.outcome, 'partial');
  assert.equal(buildPresentation(fixture(t, 'rejected', true), opts).outcome, 'partial');
  assert.equal(simulated.executionMode, 'simulated');
  assert.ok(simulated.limitations.includes('Simulated evidence: not a live mission result.'));

  const rejected = buildPresentation(fixture(t, 'rejected'), opts);
  assert.equal(rejected.outcome, 'rejected-repair');
  assert.equal(rejected.headline, OUTCOME_COPY['rejected-repair'].headline);
  assert.equal(rejected.subtitle, OUTCOME_COPY['rejected-repair'].subtitle);

  // Mission completion is independent of repair outcome: an unfinished mission is partial whatever its verdict says.
  assert.equal(buildPresentation(fixture(t, 'rejected', false, false), opts).outcome, 'partial');
  // A verified verdict without exact-head gate evidence is blocked by the report and never becomes a verified repair.
  const ungated = (() => {
    const root = mkdtempSync(join(tmpdir(), 'arima-presentation-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { ledger, store } = createFixtureLedger(root, 'ungated');
    store.appendEvent('ungated', 0, 'm2.verdict', JSON.stringify({ headSha: 'c'.repeat(40), decision: 'verified',
      reason: 'fixture-reason', simulated: false }), { state: 'CREATED', checkpoint: null });
    store.close();
    return buildPresentation(readMorningVerdict(ledger, 'ungated'), opts);
  })();
  assert.notEqual(ungated.outcome, 'verified-repair');
  assert.deepEqual(ungated.metrics[5]?.value, { state: 'value', value: 0 });
});

test('handles an empty ledger, determinism, unsafe inputs and deep freezing', t => {
  const snapshot = fixture(t);
  const first = buildPresentation(snapshot, opts);
  assert.equal(first.terminalStatus, snapshot.terminalStatus);
  assert.equal(first.outcome, deriveOutcome(snapshot));
  assert.equal(first.headline, OUTCOME_COPY[first.outcome].headline);
  assert.equal(first.subtitle, OUTCOME_COPY[first.outcome].subtitle);
  assert.deepEqual(first.metrics[0]?.value, { state: 'not-recorded' });
  assert.deepEqual(first.metrics[1]?.value, { state: 'not-recorded' });
  assert.deepEqual(first.metrics[2]?.value, { state: 'not-recorded' });
  assert.deepEqual(first.metrics[3]?.value, { state: 'not-recorded' });
  assert.deepEqual(first.metrics[4]?.value, { state: 'not-recorded' });
  assert.deepEqual(first.metrics[6]?.value, { state: 'not-recorded' });
  assert.deepEqual(first.unattended, { state: 'not-evaluated' });

  const repeated = buildPresentation(snapshot, opts);
  assert.deepEqual(first, repeated);
  assert.equal(presentationDigest(first), presentationDigest(repeated));
  assert.notEqual(presentationDigest(first), presentationDigest(buildPresentation(snapshot,
    { ...opts, generatedAtUtc: '2025-01-02T00:00:00Z' })));

  const unsafe = buildPresentation(snapshot, { ...opts, reportUrl: 'javascript:alert(1)',
    operationCodename: '<script>', repository: 'repo token=abcdef123456789' });
  assert.equal(unsafe.reportUrl, null);
  assert.equal(unsafe.operationCodename, null);
  assert.doesNotMatch(unsafe.target.repository.state === 'value' ? unsafe.target.repository.value : '', /abcdef123456789/u);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.metrics), true);
  assert.equal(Object.isFrozen(first.metrics[0]), true);
});
